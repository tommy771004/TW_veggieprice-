'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { triggerHaptic, hapticPatterns } from '@/lib/haptics'
import { ONBOARDING_DONE_EVENT, ONBOARDING_STORAGE_KEY } from '@/lib/onboarding'
import {
  ACTIVE_SERVICE_NOTICE,
  SERVICE_NOTICE_STORAGE_KEY,
  isNoticeActive,
  shouldShowNotice,
} from '@/lib/serviceNotice'

const EXIT_MS = 300
// setTimeout overflows past ~24.8 days; farther ends are caught on the next visit.
const MAX_TIMER_MS = 2 ** 31 - 1

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

/**
 * Temporary site-wide notice (see lib/serviceNotice.ts). Rendered only on the
 * client, after mount: it depends on the clock and on localStorage, so the
 * server HTML never contains it and hydration can't disagree.
 */
export function ServiceNoticeModal() {
  const notice = ACTIVE_SERVICE_NOTICE
  const pathname = usePathname()
  const [phase, setPhase] = useState<'hidden' | 'shown' | 'exiting'>('hidden')
  const [onboardingDone, setOnboardingDone] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const exitTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Remembers the close for this page session even when localStorage is blocked.
  const dismissedRef = useRef(false)
  const titleId = useId()
  const bodyId = useId()

  // Don't stack on top of the first-visit onboarding sheet: wait until it is done.
  useEffect(() => {
    if (readStorage(ONBOARDING_STORAGE_KEY)) {
      setOnboardingDone(true)
      return
    }
    const onDone = () => setOnboardingDone(true)
    window.addEventListener(ONBOARDING_DONE_EVENT, onDone)
    return () => window.removeEventListener(ONBOARDING_DONE_EVENT, onDone)
  }, [])

  // The onboarding sheet only shows on `/`; elsewhere it isn't in the way.
  const blockedByOnboarding = pathname === '/' && !onboardingDone

  // Decide on the client whether to open. Re-checked on navigation, so a
  // notice that expired while the tab sat open won't come back.
  useEffect(() => {
    if (phase !== 'hidden' || blockedByOnboarding || dismissedRef.current) return
    if (shouldShowNotice(notice, new Date(), readStorage(SERVICE_NOTICE_STORAGE_KEY))) {
      setPhase('shown')
    }
  }, [notice, pathname, phase, blockedByOnboarding])

  // Close by itself when the window ends while the dialog is open.
  useEffect(() => {
    if (phase !== 'shown' || !notice) return
    const remaining = Date.parse(notice.endsAt) - Date.now()
    if (remaining > MAX_TIMER_MS) return
    const timer = setTimeout(() => {
      dismissedRef.current = true
      setPhase('hidden')
    }, Math.max(remaining + 1000, 0))
    return () => clearTimeout(timer)
  }, [phase, notice])

  // Clear a pending close animation if the component unmounts mid-way.
  useEffect(() => () => {
    if (exitTimer.current) clearTimeout(exitTimer.current)
  }, [])

  function dismiss() {
    if (!notice || phase !== 'shown') return
    dismissedRef.current = true
    // Save right away, not after the animation, so navigating away mid-close still counts.
    try {
      localStorage.setItem(SERVICE_NOTICE_STORAGE_KEY, notice.id)
    } catch {
      // Storage blocked: close for this page view only.
    }
    triggerHaptic(hapticPatterns.success)
    setPhase('exiting')
    exitTimer.current = setTimeout(() => {
      exitTimer.current = null
      setPhase('hidden')
    }, EXIT_MS)
  }

  // Focus into the dialog, trap Tab, close on Escape, restore focus on close.
  const open = phase === 'shown'
  useEffect(() => {
    if (!open) return
    const previouslyFocused = document.activeElement as HTMLElement | null
    const node = dialogRef.current
    const focusable = () =>
      Array.from(
        node?.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      ).filter((el) => !el.hasAttribute('disabled'))

    // Start on the main action rather than the small close icon.
    ;(confirmRef.current ?? focusable()[0])?.focus()

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault()
        dismiss()
        return
      }
      if (e.key !== 'Tab') return
      const items = focusable()
      if (items.length === 0) return
      const first = items[0]
      const last = items[items.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      previouslyFocused?.focus?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  if (phase === 'hidden' || !isNoticeActive(notice, new Date())) return null

  const exiting = phase === 'exiting'

  return (
    <div
      className={`fixed inset-0 z-[120] flex items-end sm:items-center justify-center transition-opacity duration-300 ${exiting ? 'opacity-0' : 'opacity-100'}`}
    >
      <div
        className="absolute inset-0 bg-black/40 backdrop-blur-sm"
        onClick={dismiss}
        aria-hidden="true"
      />

      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        className={`relative z-10 w-full sm:max-w-md mx-4 sm:mx-0 mb-[env(safe-area-inset-bottom)] max-h-[85dvh] overflow-y-auto bg-surface rounded-t-3xl sm:rounded-3xl px-5 sm:px-8 pt-7 sm:pt-8 shadow-2xl transition-transform duration-300 ${exiting ? 'translate-y-8' : 'translate-y-0'}`}
      >
        <button
          type="button"
          onClick={dismiss}
          className="absolute top-4 right-4 w-8 h-8 flex items-center justify-center rounded-full text-outline hover:bg-surface-container transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70"
          aria-label="關閉公告"
        >
          <span aria-hidden="true" className="material-symbols-outlined" style={{ fontSize: '1.25rem' }}>close</span>
        </button>

        <div className="text-center">
          <div className="text-4xl sm:text-5xl mb-3 sm:mb-4 leading-none select-none" aria-hidden="true">{notice.emoji}</div>
          <p className="text-label-bold text-outline mb-1">系統公告</p>
          <h2 id={titleId} className="text-headline-lg font-bold text-on-surface">
            {notice.title}
          </h2>
        </div>

        <dl id={bodyId} className="mt-5 sm:mt-6 space-y-3 sm:space-y-4">
          {notice.sections.map((section) => (
            <div key={section.heading} className="rounded-2xl bg-surface-container px-4 py-3">
              <dt className="text-label-bold font-bold text-on-surface mb-1">{section.heading}</dt>
              <dd className="text-body-md sm:text-body-lg text-on-surface-variant leading-relaxed">{section.body}</dd>
            </div>
          ))}
        </dl>

        {/* Kept in view on short phone screens while the text scrolls underneath. */}
        <div className="sticky bottom-0 -mx-5 sm:-mx-8 mt-5 sm:mt-6 px-5 sm:px-8 pt-3 pb-5 sm:pb-6 bg-surface">
        <button
          ref={confirmRef}
          type="button"
          onClick={dismiss}
          className="w-full py-3.5 rounded-2xl bg-primary text-white font-bold text-label-bold transition-colors hover:bg-primary-container focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70"
        >
          我知道了
        </button>
        </div>
      </div>
    </div>
  )
}
