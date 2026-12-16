/// <reference types="vite/client" />
/**
 * Client for the Atlas Agent Engine invocation API.
 *
 * The agent does not serve HTTP itself — the platform exposes the
 * invoke/invokeStream/resume endpoints on its behalf (see
 * https://www.mongodb.com/docs/agentengine/deploy/invoke-agent). This module
 * speaks that contract: SSE `chunk_type` frames while a run streams, then
 * execution polling to detect `suspended` (human review) and resume it.
 *
 * Configure via Vite env (frontend/.env or the dev server environment):
 *   VITE_AE_BASE_URL       platform API base (local Magenta stack or cloud)
 *   VITE_AE_PROJECT_ID     project id
 *   VITE_AE_WORKSPACE_ID   workspace id
 *   VITE_AE_TOKEN          bearer token (deployed agents; local dev may not need one)
 */

export interface AeConfig {
  baseUrl: string
  projectId: string
  workspaceId: string
  token: string | null
}

export const CONFIG: AeConfig = {
  baseUrl: (import.meta.env.VITE_AE_BASE_URL ?? "").replace(/\/+$/, ""),
  projectId: import.meta.env.VITE_AE_PROJECT_ID ?? "",
  workspaceId: import.meta.env.VITE_AE_WORKSPACE_ID ?? "",
  token: import.meta.env.VITE_AE_TOKEN ?? "",
}

export function isConfigured(): boolean {
  // baseUrl may be empty (same-origin + dev proxy).
  return Boolean(CONFIG.projectId && CONFIG.workspaceId)
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    ...extra,
  }
  if (CONFIG.token) h.Authorization = `Bearer ${CONFIG.token}`
  return h
}

// ---------------------------------------------------------------- streaming

export interface InvokeMeta {
  /** Filled from the response headers (X-Session-ID / X-Execution-ID). */
  sessionId: string | null
  executionId: string | null
}

export interface StreamChunk {
  chunk_type: string
  content?: string
  /** Error message (the local stack puts it here, not in `content`). */
  error?: string
  metadata?: Record<string, unknown>
  execution_id?: string
}

/** POST invokeStream and yield each SSE frame as it arrives. */
export async function* invokeStream(
  message: string,
  sessionId: string | null,
  meta: InvokeMeta,
): AsyncGenerator<StreamChunk> {
  const res = await fetch(
    `${CONFIG.baseUrl}/api/v1/projects/${CONFIG.projectId}` +
      `/workspaces/${CONFIG.workspaceId}/invokeStream`,
    {
      method: "POST",
      headers: authHeaders(sessionId ? { "X-Session-ID": sessionId } : {}),
      body: JSON.stringify({ message }),
    },
  )
  if (!res.ok || !res.body) {
    throw new Error(`invokeStream failed: ${res.status}`)
  }
  meta.sessionId = res.headers.get("X-Session-ID") ?? sessionId
  meta.executionId = res.headers.get("X-Execution-ID")

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let sep: number
    while ((sep = buf.indexOf("\n\n")) !== -1) {
      const frame = buf.slice(0, sep)
      buf = buf.slice(sep + 2)
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data: ")) continue
        try {
          const chunk = JSON.parse(line.slice("data: ".length)) as StreamChunk
          if (chunk.execution_id) meta.executionId = chunk.execution_id
          yield chunk
        } catch {
          // Ignore non-JSON keep-alive lines.
        }
      }
    }
  }
}

// ---------------------------------------------------------------- execution lifecycle

export interface ExecutionState {
  status: string
  response?: string | null
  suspend_context?: unknown
  [key: string]: unknown
}

export async function pollExecution(executionId: string): Promise<ExecutionState> {
  const res = await fetch(
    `${CONFIG.baseUrl}/api/v1/projects/${CONFIG.projectId}` +
      `/executions/${executionId}?workspace_id=${CONFIG.workspaceId}`,
    { headers: authHeaders() },
  )
  if (!res.ok) throw new Error(`poll failed: ${res.status}`)
  return (await res.json()) as ExecutionState
}

/** Poll until the execution reaches a terminal or suspended status. */
export async function waitUntilSettled(
  executionId: string,
  onTick?: (state: ExecutionState) => void,
): Promise<ExecutionState> {
  for (;;) {
    const state = await pollExecution(executionId)
    onTick?.(state)
    if (["completed", "error", "cancelled", "suspended"].includes(state.status)) {
      return state
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
}

export async function resumeExecution(
  executionId: string,
  decision: string,
): Promise<ExecutionState> {
  const res = await fetch(
    `${CONFIG.baseUrl}/api/v1/projects/${CONFIG.projectId}` +
      `/executions/${executionId}/resume?workspace_id=${CONFIG.workspaceId}`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ decision }),
    },
  )
  if (!res.ok) throw new Error(`resume failed: ${res.status}`)
  return (await res.json()) as ExecutionState
}

/** Decisions offered by a suspended execution (agent-declared or default). */
export function allowedDecisions(state: ExecutionState): string[] {
  const ctx = state.suspend_context as Record<string, unknown> | undefined
  const list = ctx?.allowed_decisions
  if (Array.isArray(list) && list.length > 0) {
    return list.map(String)
  }
  return ["approve", "reject"]
}
