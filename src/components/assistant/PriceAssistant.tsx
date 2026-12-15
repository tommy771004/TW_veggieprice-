'use client'

import { lazy, Suspense, useCallback, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import type { AssistantView } from '@/lib/assistantCore'
import { useAssistantView } from '@/lib/client/assistantView'
import { triggerHaptic, hapticPatterns } from '@/lib/haptics'
import type { ChatEntry } from './AssistantPanel'

// The panel (and its chat code) loads only after the first tap.
const AssistantPanel = lazy(() => import('./AssistantPanel'))

/** What the page is, when the page itself published nothing (home, a market page, the seasonal pages). */
function viewFromPath(pathname: string | null): AssistantView {
  if (!pathname || pathname === '/') return { page: 'home' }
  const market = pathname.match(/^\/market\/([^/]+)/)
  if (market) {
    try {
      return { page: 'market', market: decodeURIComponent(market[1]).slice(0, 30) }
    } catch {
      return { page: 'market' }
    }
  }
  if (pathname.startsWith('/market')) return { page: 'market' }
  if (pathname.startsWith('/watchlist')) return { page: 'watchlist' }
  if (pathname.startsWith('/seasonal')) return { page: 'seasonal' }
  if (pathname.startsWith('/healthy-basket')) return { page: 'healthy-basket' }
  if (pathname.startsWith('/insights')) return { page: 'insights' }
  return { page: 'other' }
}

/** Floating entry to the 農時價 price assistant, mounted once in the root layout. */
export function PriceAssistant() {
  const pathname = usePathname()
  const published = useAssistantView()
  const view = published ?? viewFromPath(pathname)
  const [open, setOpen] = useState(false)
  const [loaded, setLoaded] = useState(false)
  // Kept here so closing the panel does not lose the conversation.
  const [entries, setEntries] = useState<ChatEntry[]>([])

  const close = useCallback(() => setOpen(false), [])
  const launcherRef = useRef<HTMLButtonElement>(null)

  return (
    <>
      <button
        ref={launcherRef}
        type="button"
        onClick={() => {
          triggerHaptic(hapticPatterns.success)
          setLoaded(true)
          setOpen(true)
        }}
        aria-label="開啟農時價助理"
        aria-haspopup="dialog"
        className="assistant-launcher fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] left-4 z-40 flex h-12 items-center gap-2 rounded-full pl-1.5 pr-4 text-label-bold font-semibold text-white md:bottom-8 md:left-6"
      >
        <span className="assistant-launcher-icon flex h-9 w-9 items-center justify-center rounded-full" aria-hidden="true">
          <span className="material-symbols-outlined" style={{ fontSize: '1.25rem' }}>
            eco
          </span>
        </span>
        問行情
      </button>
      {loaded && (
        <Suspense fallback={null}>
          <AssistantPanel open={open} onClose={close} view={view} entries={entries} setEntries={setEntries} launcherRef={launcherRef} />
        </Suspense>
      )}
    </>
  )
}
