'use client'

import { useEffect, useSyncExternalStore } from 'react'
import type { AssistantView } from '@/lib/assistantCore'

// The page the user is on tells the assistant which crop and market "this"
// means. Pages publish what they show; the assistant reads it when asked.

let current: AssistantView | null = null
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getAssistantView(): AssistantView | null {
  return current
}

export function useAssistantView(): AssistantView | null {
  return useSyncExternalStore(subscribe, getAssistantView, () => null)
}

/** Publishes `view` while the calling page is mounted and the values are current. */
export function usePublishAssistantView(view: AssistantView) {
  const { page, crop, query, market, marketType } = view
  useEffect(() => {
    const next: AssistantView = { page, crop, query, market, marketType }
    current = next
    emit()
    return () => {
      if (current === next) {
        current = null
        emit()
      }
    }
  }, [page, crop, query, market, marketType])
}
