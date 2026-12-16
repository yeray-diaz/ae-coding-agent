/// <reference types="vite/client" />
/**
 * Client for the ae-coding-agent local API server (the Python backend).
 *
 * Turns are consumed as Server-Sent Events: POST the message, then read
 * tool_call / tool_result / status events off the streaming response.
 */

export const API_BASE: string =
  import.meta.env.VITE_API_URL ?? "http://localhost:8000"

export interface Approval {
  id: string
  command: string | null
}

export type TurnStatus =
  | { status: "complete"; response: string | null }
  | { status: "awaiting_approval"; approvals: Approval[] }
  | { status: "error"; detail: string }

export type TurnEvent =
  | { kind: "tool_call"; tool: string; args: unknown }
  | { kind: "tool_result"; tool: string | null; result: string }
  | { kind: "status"; status: TurnStatus }

export interface ChatMessage {
  role: string
  content: string
}

/** POST `path` with a JSON body and yield the SSE events it streams. */
export async function* streamTurn(
  path: string,
  body: unknown,
): AsyncGenerator<TurnEvent> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!res.ok || !res.body) {
    throw new Error(`API error ${res.status}`)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let sep: number
    while ((sep = buf.indexOf("\n\n")) !== -1) {
      const block = buf.slice(0, sep)
      buf = buf.slice(sep + 2)
      const event = parseSSEBlock(block)
      if (event) yield event
    }
  }
}

function parseSSEBlock(block: string): TurnEvent | null {
  let event: string | null = null
  let data: unknown = null
  for (const line of block.split("\n")) {
    if (line.startsWith("event: ")) event = line.slice("event: ".length)
    else if (line.startsWith("data: ")) data = JSON.parse(line.slice("data: ".length))
  }
  if (event === null) return null
  const payload = data as Record<string, unknown>
  switch (event) {
    case "tool_call":
      return { kind: "tool_call", tool: payload.tool as string, args: payload.args }
    case "tool_result":
      return {
        kind: "tool_result",
        tool: (payload.tool as string | null) ?? null,
        result: payload.result as string,
      }
    case "status":
      return { kind: "status", status: data as TurnStatus }
    default:
      return null
  }
}

export async function createSession(): Promise<string> {
  const res = await fetch(`${API_BASE}/sessions`, { method: "POST" })
  if (!res.ok) throw new Error(`API error ${res.status}`)
  return (await res.json()).thread_id as string
}

export async function fetchHistory(threadId: string): Promise<ChatMessage[]> {
  const res = await fetch(`${API_BASE}/sessions/${threadId}/messages`)
  if (!res.ok) throw new Error(`API error ${res.status}`)
  return (await res.json()).messages as ChatMessage[]
}
