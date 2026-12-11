'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Dispatch, FormEvent, RefObject, SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import {
  MAX_HISTORY_MESSAGES,
  MAX_MESSAGE_LENGTH,
  SCOPE_REPLY,
  type AssistantReply,
  type AssistantView,
} from '@/lib/assistantCore'
import {
  CLOSE_FALLBACK_EASING,
  CLOSE_SPRING,
  OPEN_FALLBACK_EASING,
  OPEN_SPRING,
  springEasing,
  startScale,
  transformOrigin,
} from '@/lib/client/assistantMotion'

export interface ChatEntry {
  id: number
  role: 'user' | 'assistant'
  text: string
  sources?: AssistantReply['sources']
  error?: boolean
  /** Questions left today, as the server reported with this answer. */
  remaining?: number
}

interface AssistantPanelProps {
  open: boolean
  onClose: () => void
  view: AssistantView
  entries: ChatEntry[]
  setEntries: Dispatch<SetStateAction<ChatEntry[]>>
  /** The 問行情 button: the panel grows out of it and shrinks back into it. */
  launcherRef?: RefObject<HTMLElement | null>
}

const MARKET_TYPE_LABEL: Record<string, string> = {
  Veg: '蔬菜',
  Fruit: '水果',
  Flower: '花卉',
  meat: '肉品',
  seafood: '漁產',
}

/** The crop or keyword the current page is about, if any. */
function viewSubject(view: AssistantView): string | undefined {
  return view.crop ?? view.query
}

function viewLabel(view: AssistantView): string | undefined {
  const parts = [viewSubject(view), view.market, view.marketType && !viewSubject(view) ? MARKET_TYPE_LABEL[view.marketType] : undefined]
    .filter((part): part is string => Boolean(part))
  return parts.length > 0 ? parts.join(' · ') : undefined
}

function suggestionsFor(view: AssistantView): string[] {
  const subject = viewSubject(view)
  if (subject) {
    return [`${subject}今天多少錢？`, `哪個市場的${subject}最便宜？`, `${subject}最近一個月是漲還是跌？`]
  }
  return ['今天高麗菜多少錢？', '香蕉哪個市場最便宜？', '番茄最近是漲還是跌？']
}

let nextId = 1

const OPEN_MOTION = springEasing(OPEN_SPRING)
const CLOSE_MOTION = springEasing(CLOSE_SPRING)

function supportsLinearEasing(): boolean {
  return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('transition-timing-function', 'linear(0, 1)')
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** The panel's scale and opacity right now, so an interrupted animation can carry on from there. */
function currentPose(dialog: HTMLElement, backdrop: HTMLElement) {
  const style = getComputedStyle(dialog)
  let scale = 1
  if (style.transform && style.transform !== 'none' && typeof DOMMatrixReadOnly === 'function') {
    scale = new DOMMatrixReadOnly(style.transform).a
  }
  return { scale, opacity: Number(style.opacity), backdrop: Number(getComputedStyle(backdrop).opacity) }
}

export default function AssistantPanel({ open, onClose, view, entries, setEntries, launcherRef }: AssistantPanelProps) {
  const [input, setInput] = useState('')
  const [pending, setPending] = useState(false)
  // The newest count the server sent; unknown until the first answer today.
  const remainingToday = [...entries].reverse().find((entry) => entry.remaining !== undefined)?.remaining
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const backdropRef = useRef<HTMLDivElement>(null)
  const animationsRef = useRef<Animation[]>([])
  // Stays true through the closing animation, so the panel can shrink away.
  const [mounted, setMounted] = useState(open)
  if (open && !mounted) setMounted(true)

  // Opening grows the panel out of the 問行情 button on a light spring;
  // closing shrinks it back in. A second tap mid-animation carries on from
  // where the panel is. With reduced motion it only fades.
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    const backdrop = backdropRef.current
    if (!mounted) return
    if (!dialog || !backdrop || typeof dialog.animate !== 'function') {
      if (!open) setMounted(false)
      return
    }
    const running = animationsRef.current.some((animation) => animation.playState === 'running')
    const from = running ? currentPose(dialog, backdrop) : null
    animationsRef.current.forEach((animation) => animation.cancel())

    const reduced = prefersReducedMotion()
    const panelRect = dialog.getBoundingClientRect()
    const launcherRect = launcherRef?.current?.getBoundingClientRect() ?? null
    const smallest = reduced ? 1 : startScale(panelRect, launcherRect)
    dialog.style.transformOrigin = transformOrigin(panelRect, launcherRect)
    const linear = supportsLinearEasing()

    if (open) {
      const motion = reduced ? { easing: 'ease-out', durationMs: 150 } : OPEN_MOTION
      const scale = from?.scale ?? smallest
      animationsRef.current = [
        dialog.animate([{ transform: `scale(${scale})` }, { transform: 'scale(1)' }], {
          duration: motion.durationMs,
          easing: reduced ? motion.easing : linear ? motion.easing : OPEN_FALLBACK_EASING,
        }),
        dialog.animate([{ opacity: from?.opacity ?? 0 }, { opacity: 1 }], { duration: reduced ? 150 : 180, easing: 'ease-out' }),
        backdrop.animate([{ opacity: from?.backdrop ?? 0 }, { opacity: 1 }], { duration: reduced ? 150 : 280, easing: 'ease-out' }),
      ]
      return
    }

    const motion = reduced ? { easing: 'ease-in', durationMs: 150 } : CLOSE_MOTION
    const scale = from?.scale ?? 1
    const opacity = from?.opacity ?? 1
    const shrink = dialog.animate([{ transform: `scale(${scale})` }, { transform: `scale(${smallest})` }], {
      duration: motion.durationMs,
      easing: reduced ? motion.easing : linear ? motion.easing : CLOSE_FALLBACK_EASING,
      fill: 'forwards',
    })
    animationsRef.current = [
      shrink,
      // Hold, then fade as it reaches the button, as an iOS popover does.
      dialog.animate([{ opacity, offset: 0 }, { opacity, offset: reduced ? 0 : 0.2 }, { opacity: 0 }], {
        duration: reduced ? 150 : Math.round(motion.durationMs * 0.6),
        easing: 'ease-in',
        fill: 'forwards',
      }),
      backdrop.animate([{ opacity: from?.backdrop ?? 1 }, { opacity: 0 }], { duration: reduced ? 150 : 220, easing: 'ease-in', fill: 'forwards' }),
    ]
    shrink.finished.then(() => setMounted(false)).catch(() => {
      // Cancelled: reopened before it finished.
    })
  }, [open, mounted, launcherRef])

  // Escape closes; the page behind does not scroll; focus returns to the
  // launcher (the previously focused element) on close. Focus starts in the
  // input only with a mouse or trackpad: on a phone that would open the
  // on-screen keyboard before the user has read anything, so focus goes to
  // the dialog itself and the keyboard opens when they tap the input.
  useEffect(() => {
    if (!open) return
    const previouslyFocused = document.activeElement as HTMLElement | null
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
      if (event.key !== 'Tab' || !dialogRef.current) return
      const focusable = dialogRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), textarea:not([disabled])')
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const finePointer = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: fine)').matches
    if (finePointer) inputRef.current?.focus()
    else dialogRef.current?.focus({ preventScroll: true })
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = previousOverflow
      previouslyFocused?.focus?.()
    }
  }, [open, onClose])

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' })
  }, [entries, pending])

  async function ask(question: string) {
    const message = question.trim()
    if (!message || pending) return
    const history = entries
      .filter((entry) => !entry.error)
      .slice(-MAX_HISTORY_MESSAGES)
      .map((entry) => ({ role: entry.role, content: entry.text }))
    setEntries((prev) => [...prev, { id: nextId++, role: 'user', text: message }])
    setInput('')
    setPending(true)
    try {
      const res = await fetch('/api/assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, history, view }),
      })
      const json = (await res.json().catch(() => ({}))) as Partial<AssistantReply> & { error?: string }
      if (!res.ok || typeof json.text !== 'string') {
        const remaining = typeof json.remaining === 'number' ? json.remaining : undefined
        setEntries((prev) => [...prev, { id: nextId++, role: 'assistant', text: json.error || '助理暫時無法回答，請稍後再試。', error: true, remaining }])
        return
      }
      const text = json.text
      const remaining = typeof json.remaining === 'number' ? json.remaining : undefined
      setEntries((prev) => [...prev, { id: nextId++, role: 'assistant', text, sources: json.sources, remaining }])
    } catch {
      setEntries((prev) => [...prev, { id: nextId++, role: 'assistant', text: '網路連線異常，請稍後再試。', error: true }])
    } finally {
      setPending(false)
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    void ask(input)
  }

  if (!mounted) return null
  const label = viewLabel(view)

  return createPortal(
    <div className={`fixed inset-0 z-[110] flex items-end justify-center md:items-center md:p-4 ${open ? '' : 'pointer-events-none'}`}>
      <div ref={backdropRef} className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} aria-hidden="true" />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="price-assistant-title"
        tabIndex={-1}
        inert={!open}
        className="relative z-10 flex outline-none h-[85dvh] w-full flex-col overflow-hidden rounded-t-3xl bg-surface text-on-surface shadow-elevation-5 md:h-[70vh] md:max-w-[420px] md:rounded-3xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-black/5 p-4">
          <div className="min-w-0">
            <h2 id="price-assistant-title" className="text-label-bold font-semibold text-primary">農時價助理</h2>
            <p className="mt-0.5 text-body-sm text-on-surface-variant">
              {label ? `正在看：${label}` : '只回答批發行情相關問題'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="關閉農時價助理"
            className="touch-target -mr-2 -mt-2 flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container"
          >
            <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: '1.375rem' }}>
              close
            </span>
          </button>
        </div>

        <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto p-4" aria-live="polite">
          <p className="max-w-[85%] rounded-2xl rounded-tl-md bg-surface-container px-3 py-2 text-body-sm">{SCOPE_REPLY}</p>
          {entries.map((entry) =>
            entry.role === 'user' ? (
              <p key={entry.id} className="ml-auto max-w-[85%] whitespace-pre-line rounded-2xl rounded-tr-md bg-primary px-3 py-2 text-body-sm text-on-primary">
                {entry.text}
              </p>
            ) : (
              <div key={entry.id} className="max-w-[85%]">
                <p className={`whitespace-pre-line rounded-2xl rounded-tl-md px-3 py-2 text-body-sm ${entry.error ? 'bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-200' : 'bg-surface-container'}`}>
                  {entry.text}
                </p>
                {entry.sources && entry.sources.length > 0 && (
                  <p className="mt-1 px-1 text-[11px] text-on-surface-variant">
                    依據農業部批發行情：{entry.sources.map((source) => `${source.crop}${source.date ? `（${source.date}）` : ''}`).join('、')}
                  </p>
                )}
              </div>
            ),
          )}
          {pending && (
            <p className="max-w-[85%] rounded-2xl rounded-tl-md bg-surface-container px-3 py-2 text-body-sm text-on-surface-variant">
              查詢行情中…
            </p>
          )}
        </div>

        {entries.length === 0 && (
          <div className="flex flex-wrap gap-2 px-4 pb-2" role="group" aria-label="建議問題">
            {suggestionsFor(view).map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                onClick={() => void ask(suggestion)}
                disabled={pending}
                className="rounded-full bg-primary/10 px-3 py-1.5 text-body-sm text-primary transition-colors hover:bg-primary/15 disabled:opacity-50"
              >
                {suggestion}
              </button>
            ))}
          </div>
        )}

        <form onSubmit={onSubmit} className="border-t border-black/5 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
          <div className="flex items-end gap-2">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void ask(input)
                }
              }}
              rows={1}
              maxLength={MAX_MESSAGE_LENGTH}
              placeholder="例如：高麗菜今天哪個市場最便宜？"
              aria-label="輸入行情問題"
              /* 16px on touch screens: iOS zooms the whole page into any field with smaller text. */
              className="max-h-28 min-h-11 flex-1 resize-none rounded-2xl bg-surface-container px-3 py-2.5 text-[16px] leading-6 outline-none focus:ring-2 focus:ring-primary/40 [@media(pointer:fine)]:text-body-sm"
            />
            <button
              type="submit"
              disabled={pending || !input.trim()}
              aria-label="送出問題"
              className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full bg-primary text-on-primary transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: '1.25rem' }}>
                arrow_upward
              </span>
            </button>
          </div>
          <p className="mt-1.5 px-1 text-[11px] text-on-surface-variant">
            {remainingToday !== undefined && (
              <span className="font-medium text-on-surface">
                {remainingToday > 0 ? `今天還可以問 ${remainingToday} 題。` : '今天的提問次數已用完，明天再來。'}
              </span>
            )}
            價格為批發市場均價，不是零售價。資料來源：農業部農產品交易行情。
          </p>
        </form>
      </div>
    </div>,
    document.body,
  )
}
