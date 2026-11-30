import React from 'react'
import { useChat } from '@/stores/chat'
import { useApp } from '@/stores/app'

/**
 * One-tap replies the Mac suggested for the agent's last message (Settings > Suggested replies). Shown only while the
 * agent is idle, the composer is empty and the suggestions still answer the last message; typing hides them.
 */
export function SuggestedReplies({ workspaceId, disabled }: { workspaceId: string; disabled: boolean }): React.JSX.Element | null {
  const suggestions = useChat((s) => s.chats[workspaceId]?.suggestions)
  const lastId = useChat((s) => s.chats[workspaceId]?.items.at(-1)?.id)
  const busy = useChat((s) => s.chats[workspaceId]?.busy ?? false)
  const draft = useChat((s) => s.chats[workspaceId]?.draft ?? '')
  const send = useChat((s) => s.send)
  const enabled = useApp((s) => s.settings.replySuggestions !== false)
  if (!enabled || disabled || busy || !suggestions || suggestions.itemId !== lastId || draft.trim()) return null
  return (
    <div role="group" aria-label="Suggested replies" className="flex flex-wrap gap-1.5 px-2 pt-2">
      {suggestions.replies.map((reply) => (
        <button
          key={reply}
          type="button"
          onClick={() => void send(workspaceId, reply)}
          className="rounded-full border border-accent/40 bg-accent/10 px-3 py-1 text-[12px] text-accent hover:bg-accent/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
        >
          {reply}
        </button>
      ))}
    </div>
  )
}
