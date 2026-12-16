import { createFileRoute } from '@tanstack/react-router'
import * as React from 'react'

import {
  createSession,
  fetchHistory,
  streamTurn,
  type Approval,
  type ChatMessage,
} from '~/lib/api'

export const Route = createFileRoute('/')({
  component: Chat,
})

// ---------------------------------------------------------------- model

type ChatItem =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool_call'; tool: string; args: unknown }
  | { kind: 'tool_result'; tool: string | null; result: string }

const SESSION_KEY = 'ae-coding-agent-session'

function historyToItems(messages: ChatMessage[]): ChatItem[] {
  const items: ChatItem[] = []
  for (const m of messages) {
    if (m.role === 'user') items.push({ kind: 'user', text: m.content })
    else if (m.role === 'assistant' && m.content)
      items.push({ kind: 'assistant', text: m.content })
  }
  return items
}

// ---------------------------------------------------------------- component

function Chat() {
  const [threadId, setThreadId] = React.useState<string | null>(null)
  const [items, setItems] = React.useState<ChatItem[]>([])
  const [input, setInput] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [approvals, setApprovals] = React.useState<Approval[]>([])
  const [error, setError] = React.useState<string | null>(null)
  const bottomRef = React.useRef<HTMLDivElement>(null)

  // Resume the previous session (from localStorage) or start a fresh one.
  React.useEffect(() => {
    let cancelled = false
    ;(async () => {
      const saved =
        typeof localStorage !== 'undefined'
          ? localStorage.getItem(SESSION_KEY)
          : null
      try {
        if (saved) {
          const history = await fetchHistory(saved)
          if (cancelled) return
          setThreadId(saved)
          setItems(historyToItems(history))
        } else {
          const id = await createSession()
          if (cancelled) return
          setThreadId(id)
          localStorage.setItem(SESSION_KEY, id)
        }
      } catch {
        if (!cancelled) setError('Could not reach the agent API server.')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // Keep the newest message in view.
  React.useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [items, busy, approvals])

  async function consumeTurn(path: string, body: unknown) {
    setBusy(true)
    setError(null)
    try {
      for await (const event of streamTurn(path, body)) {
        if (event.kind === 'tool_call') {
          setItems((prev) => [
            ...prev,
            { kind: 'tool_call', tool: event.tool, args: event.args },
          ])
        } else if (event.kind === 'tool_result') {
          setItems((prev) => [
            ...prev,
            { kind: 'tool_result', tool: event.tool, result: event.result },
          ])
        } else if (event.kind === 'status') {
          const status = event.status
          if (status.status === 'complete') {
            if (status.response) {
              setItems((prev) => [
                ...prev,
                { kind: 'assistant', text: status.response },
              ])
            }
          } else if (status.status === 'awaiting_approval') {
            setApprovals(status.approvals)
          } else {
            setError(status.detail)
          }
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Turn failed')
    } finally {
      setBusy(false)
    }
  }

  async function send(text: string) {
    if (!threadId || !text.trim() || busy) return
    setInput('')
    setItems((prev) => [...prev, { kind: 'user', text }])
    await consumeTurn(`/sessions/${threadId}/messages`, { message: text })
  }

  async function decide(approval: Approval, approved: boolean) {
    if (!threadId || busy) return
    setApprovals([])
    setItems((prev) => [
      ...prev,
      {
        kind: 'user',
        text: approved
          ? `Approved: ${approval.command ?? '(unknown command)'}`
          : `Denied: ${approval.command ?? '(unknown command)'}`,
      },
    ])
    await consumeTurn(`/sessions/${threadId}/approvals`, {
      decisions: { [approval.id]: approved },
    })
  }

  async function newSession() {
    if (busy) return
    try {
      const id = await createSession()
      setThreadId(id)
      localStorage.setItem(SESSION_KEY, id)
      setItems([])
      setApprovals([])
      setError(null)
    } catch {
      setError('Could not reach the agent API server.')
    }
  }

  return (
    <div className="mx-auto flex h-screen max-w-3xl flex-col">
      <header className="flex items-center justify-between border-b border-gray-200 px-4 py-3 dark:border-gray-800">
        <div>
          <h1 className="text-lg font-semibold">ae-coding-agent</h1>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {threadId ? `session ${threadId.slice(0, 8)}…` : 'connecting…'}
          </p>
        </div>
        <button
          type="button"
          onClick={newSession}
          disabled={busy || !threadId}
          className="rounded-md border border-gray-300 px-3 py-1.5 text-sm hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800"
        >
          New session
        </button>
      </header>

      <main className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {items.length === 0 && !busy && (
          <p className="text-sm text-gray-500 dark:text-gray-400">
            Ask the agent to do something in this workspace — it can read,
            write, search, and run commands (commands need your approval).
          </p>
        )}
        {items.map((item, i) => (
          <ItemView key={i} item={item} />
        ))}
        {busy && (
          <p className="animate-pulse text-sm text-gray-500 dark:text-gray-400">
            working…
          </p>
        )}
        {approvals.map((approval) => (
          <div
            key={approval.id}
            className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-700 dark:bg-amber-950"
          >
            <p className="mb-2 font-medium">
              The agent wants to run a command:
            </p>
            <code className="block break-all rounded bg-black/5 p-2 font-mono text-xs dark:bg-white/10">
              {approval.command ?? '(no command)'}
            </code>
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => decide(approval, true)}
                className="rounded-md bg-green-600 px-3 py-1.5 text-white hover:bg-green-700 disabled:opacity-50"
              >
                Approve
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => decide(approval, false)}
                className="rounded-md border border-gray-300 px-3 py-1.5 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800"
              >
                Deny
              </button>
            </div>
          </div>
        ))}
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
          disabled={busy || approvals.length > 0 || !threadId}
          className="flex-1 resize-none rounded-md border border-gray-300 p-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-900"
        />
        <button
          type="submit"
          disabled={busy || !input.trim() || !threadId || approvals.length > 0}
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
        <div className="max-w-[80%] rounded-lg bg-blue-600 px-3 py-2 text-sm text-white">
          {item.text}
        </div>
      </div>
    )
  }
  if (item.kind === 'assistant') {
    return (
      <div className="flex justify-start">
        <div className="max-w-[80%] whitespace-pre-wrap rounded-lg bg-gray-100 px-3 py-2 text-sm dark:bg-gray-800">
          {item.text}
        </div>
      </div>
    )
  }
  if (item.kind === 'tool_call') {
    return (
      <div className="pl-1 font-mono text-xs text-gray-500 dark:text-gray-400">
        🔧 <span className="font-semibold">{item.tool}</span>{' '}
        {JSON.stringify(item.args)}
      </div>
    )
  }
  return (
    <details className="pl-1 font-mono text-xs text-gray-500 dark:text-gray-400">
      <summary className="cursor-pointer">
        ✓ {item.tool ?? 'tool'} result ({item.result.length} chars)
      </summary>
      <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-black/5 p-2 dark:bg-white/5">
        {item.result}
      </pre>
    </details>
  )
}
