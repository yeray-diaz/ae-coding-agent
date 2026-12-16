import { createFileRoute } from '@tanstack/react-router'
import * as React from 'react'

import {
  isConfigured,
  invokeStream,
  parseSuspendInterrupts,
  resumeStream,
  waitUntilSettled,
  type InvokeMeta,
  type StreamChunk,
  type SuspendInterrupt,
} from '~/lib/api'

export const Route = createFileRoute('/')({
  component: Chat,
})

// ---------------------------------------------------------------- model

type ChatItem =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; live?: boolean }
  | { kind: 'step'; text: string }

interface SuspendState {
  sessionId: string | null
  executionId: string
  interrupts: SuspendInterrupt[]
}

const SESSION_KEY = 'ae-coding-agent-session'
const USER_KEY = 'ae-coding-agent-user'

function describeStep(chunk: { metadata?: Record<string, unknown> }): string {
  const meta = chunk.metadata ?? {}
  const name = (meta.tool_name ?? meta.tool ?? meta.name ?? meta.phase ?? '') as string
  const phase = (meta.phase ?? '') as string
  return name
    ? `step: ${name}${phase ? ` (${phase})` : ''}`
    : 'step'
}

// ---------------------------------------------------------------- component

function Chat() {
  const [items, setItems] = React.useState<ChatItem[]>([])
  const [input, setInput] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [suspend, setSuspend] = React.useState<SuspendState | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  // Session id lives in state (not a ref read at render time) so SSR and
  // client agree on the first paint; localStorage is client-only.
  const [sessionId, setSessionId] = React.useState<string | null>(null)
  // Per-user memory identity, forwarded as a custom header on every request.
  const [userId, setUserId] = React.useState<string>('')
  const bottomRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    const saved = localStorage.getItem(SESSION_KEY)
    if (saved) setSessionId(saved)
    setUserId(localStorage.getItem(USER_KEY) ?? '')
  }, [])

  React.useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [items, busy, suspend])

  function appendAssistant(text: string) {
    setItems((prev) => [...prev, { kind: 'assistant', text }])
  }

  function appendLiveText(delta: string) {
    setItems((prev) => {
      const last = prev[prev.length - 1]
      if (last?.kind === 'assistant' && last.live) {
        const next = [...prev]
        next[prev.length - 1] = {
          kind: 'assistant',
          text: last.text + delta,
          live: true,
        }
        return next
      }
      return [...prev, { kind: 'assistant', text: delta, live: true }]
    })
  }

  function sealLiveText() {
    setItems((prev) =>
      prev.map((it) =>
        it.kind === 'assistant' && it.live ? { ...it, live: false } : it,
      ),
    )
  }

  /** Consume one turn stream (a message or a resume) into the UI. */
  async function consume(
    gen: AsyncGenerator<StreamChunk>,
    meta: InvokeMeta,
  ) {
    let streamed = ''
    let terminal = false
    for await (const chunk of gen) {
      if (chunk.chunk_type === 'text' && chunk.content) {
        streamed += chunk.content
        appendLiveText(chunk.content)
      } else if (chunk.chunk_type === 'progress' || chunk.chunk_type === 'step') {
        setItems((prev) => [...prev, { kind: 'step', text: describeStep(chunk) }])
      } else if (chunk.chunk_type === 'error') {
        setError(chunk.error || chunk.content || 'run failed')
        terminal = true
      } else if (chunk.chunk_type === 'done') {
        const st = chunk.metadata ?? {}
        if (st.status === 'suspended') {
          setSuspend({
            sessionId: meta.sessionId,
            executionId: chunk.execution_id ?? meta.executionId ?? '',
            interrupts: parseSuspendInterrupts({
              status: 'suspended',
              suspend_context: st.suspend_context,
            }),
          })
        }
        terminal = true
      } else if (chunk.chunk_type === 'metadata') {
        const st = chunk.metadata ?? {}
        if (st.status === 'suspended' || st.suspend_context) {
          setSuspend({
            sessionId: meta.sessionId,
            executionId: chunk.execution_id ?? meta.executionId ?? '',
            interrupts: parseSuspendInterrupts({
              status: 'suspended',
              suspend_context: st.suspend_context,
            }),
          })
          terminal = true
        }
      }
    }
    sealLiveText()
    if (meta.sessionId) {
      setSessionId(meta.sessionId)
      localStorage.setItem(SESSION_KEY, meta.sessionId)
    }
    // Opportunistic: the local Magenta stack has no executions poll
    // endpoint (404); a deployed one does. Ignore poll failures — the
    // stream already reported error/done/suspend when it could.
    if (!terminal && meta.executionId) {
      try {
        const state = await waitUntilSettled(meta.executionId)
        if (state.status === 'suspended') {
          setSuspend({
            sessionId: meta.sessionId,
            executionId: meta.executionId,
            interrupts: parseSuspendInterrupts(state),
          })
        } else if (state.status === 'error') {
          setError('The run failed — see the execution logs.')
        } else if (!streamed && state.response) {
          appendAssistant(String(state.response))
        }
      } catch {
        // no poll endpoint on this stack
      }
    }
  }

  async function send(text: string) {
    if (!text.trim() || busy || suspend) return
    setInput('')
    setError(null)
    setItems((prev) => [...prev, { kind: 'user', text }])
    setBusy(true)
    const meta: InvokeMeta = { sessionId, executionId: null }
    try {
      await consume(invokeStream(text, sessionId, meta, userId || undefined), meta)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Turn failed'
      setError(msg.includes('409')
        ? 'This session has a suspended execution waiting for a decision. Approve it above, or start a New session.'
        : msg)
    } finally {
      setBusy(false)
    }
  }

  async function decide(decision: string) {
    if (!suspend || busy) return
    const { sessionId: sid, interrupts } = suspend
    setSuspend(null)
    setItems((prev) => [
      ...prev,
      { kind: 'user', text: `Decision: ${decision}` },
    ])
    setBusy(true)
    const resumeMap: Record<string, string> = {}
    for (const interrupt of interrupts) resumeMap[interrupt.id] = decision
    const meta: InvokeMeta = { sessionId: sid, executionId: suspend.executionId }
    try {
      // The session continue path streams the resumed turn, so the
      // approval completes in place — no separate resume endpoint needed.
      await consume(
        resumeStream(sid ?? '', resumeMap, meta, userId || undefined),
        meta,
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Resume failed')
    } finally {
      setBusy(false)
    }
  }

  function newSession() {
    if (busy) return
    setSessionId(null)
    localStorage.removeItem(SESSION_KEY)
    setItems([])
    setSuspend(null)
    setError(null)
  }

  if (!isConfigured()) {
    return (
      <div className="mx-auto max-w-2xl p-6">
        <h1 className="mb-3 text-lg font-semibold">ae-coding-agent</h1>
        <div className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm dark:border-amber-700 dark:bg-amber-950">
          <p className="mb-2 font-medium">Frontend not configured.</p>
          <p className="mb-2">
            Set these in <code>frontend/.env</code> (then restart{' '}
            <code>npm run dev</code>):
          </p>
          <pre className="rounded bg-black/5 p-2 font-mono text-xs dark:bg-white/10">
            {`VITE_AE_BASE_URL=…      # local Magenta stack or cloud API
VITE_AE_PROJECT_ID=…
VITE_AE_WORKSPACE_ID=…
VITE_AE_TOKEN=…         # optional; deployed agents need a bearer token`}
          </pre>
          <p className="mt-2">
            Start the agent with <code>agentengine dev up</code> (or deploy
            it), then point the UI at the invocation API.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="mx-auto flex h-screen max-w-3xl flex-col">
      <header className="flex items-center justify-between border-b border-gray-200 px-4 py-3 dark:border-gray-800">
        <div>
          <h1 className="text-lg font-semibold">ae-coding-agent</h1>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {sessionId
              ? `session ${sessionId.slice(0, 8)}…`
              : 'new session — invoke API via Atlas Agent Engine'}
          </p>
        </div>
        <label className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
          user (memory)
          <input
            value={userId}
            onChange={(e) => {
              setUserId(e.target.value)
              localStorage.setItem(USER_KEY, e.target.value)
            }}
            placeholder="default"
            className="w-24 rounded-md border border-gray-300 px-2 py-1 text-xs dark:border-gray-700 dark:bg-gray-900"
          />
        </label>
        <button
          type="button"
          onClick={newSession}
          disabled={busy}
          className="rounded-md border border-gray-300 px-3 py-1.5 text-sm hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800"
        >
          New session
        </button>
      </header>

      <main className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {items.length === 0 && !busy && (
          <p className="text-sm text-gray-500 dark:text-gray-400">
            Ask the agent to do something — it can read, write, search, and run
            commands (commands pause for your approval).
          </p>
        )}
        {items.map((item, i) => (
          <ItemView key={i} item={item} />
        ))}
        {busy && !suspend && (
          <p className="animate-pulse text-sm text-gray-500 dark:text-gray-400">
            working…
          </p>
        )}
        {suspend && (
          <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-700 dark:bg-amber-950">
            <p className="mb-2 font-medium">
              Execution suspended for human review:
            </p>
            {suspend.interrupts.map((interrupt) => (
              <code
                key={interrupt.id}
                className="mb-2 block break-all rounded bg-black/5 p-2 font-mono text-xs dark:bg-white/10"
              >
                {interrupt.command ?? '(no command)'}
              </code>
            ))}
            <div className="flex flex-wrap gap-2">
              {(suspend.interrupts[0]?.allowed_decisions ?? ['approve', 'reject']).map(
                (decision) => (
                  <button
                    key={decision}
                    type="button"
                    disabled={busy}
                    onClick={() => decide(decision)}
                    className="rounded-md bg-green-600 px-3 py-1.5 text-white hover:bg-green-700 disabled:opacity-50"
                  >
                    {decision}
                  </button>
                ),
              )}
            </div>
          </div>
        )}
        {error && (
          <p className="rounded-md border border-red-300 bg-red-50 p-2 text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-300">
            {error}
          </p>
        )}
        <div ref={bottomRef} />
      </main>

      <form
        className="flex gap-2 border-t border-gray-200 p-3 dark:border-gray-800"
        onSubmit={(e) => {
          e.preventDefault()
          void send(input)
        }}
      >
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void send(input)
            }
          }}
          rows={2}
          placeholder={busy ? 'Working…' : 'Ask the agent… (Enter to send)'}
          disabled={busy || suspend !== null}
          className="flex-1 resize-none rounded-md border border-gray-300 p-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-900"
        />
        <button
          type="submit"
          disabled={busy || suspend !== null || !input.trim()}
          className="self-stretch rounded-md bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
        >
          Send
        </button>
      </form>
    </div>
  )
}

// ---------------------------------------------------------------- item rendering

function ItemView({ item }: { item: ChatItem }) {
  if (item.kind === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[80%] whitespace-pre-wrap rounded-lg bg-blue-600 px-3 py-2 text-sm text-white">
          {item.text}
        </div>
      </div>
    )
  }
  if (item.kind === 'assistant') {
    return (
      <div className="flex justify-start">
        <div
          className={`max-w-[80%] whitespace-pre-wrap rounded-lg bg-gray-100 px-3 py-2 text-sm dark:bg-gray-800${
            item.live ? ' ring-1 ring-blue-400' : ''
          }`}
        >
          {item.text}
          {item.live && (
            <span className="ml-1 inline-block h-3 w-1.5 animate-pulse bg-blue-500 align-middle" />
          )}
        </div>
      </div>
    )
  }
  return (
    <div className="pl-1 font-mono text-xs text-gray-500 dark:text-gray-400">
      ⚙ {item.text}
    </div>
  )
}
