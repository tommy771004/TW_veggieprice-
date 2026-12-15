'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Dispatch, FormEvent, RefObject, SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import {
  MAX_HISTORY_MESSAGES,
  MAX_MESSAGE_LENGTH,
  MAX_WATCHLIST_NAMES,
  SCOPE_REPLY,
  type AssistantReply,
  type AssistantView,
} from '@/lib/assistantCore'
import { cropPageHref } from '@/lib/cropLinks'
import {
  CLOSE_FALLBACK_EASING,
  CLOSE_SPRING,
  OPEN_FALLBACK_EASING,
  OPEN_SPRING,
  springEasing,
  startScale,
  transformOrigin,
} from '@/lib/client/assistantMotion'
import { getWatchlist } from '@/lib/watchlist'
import type { WatchlistItem } from '@/lib/types'
import { isAggregateMarket } from '@/lib/constants'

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

interface Suggestion {
  icon: string
  title: string
  text: string
}

const WATCHLIST_SUGGESTIONS: Suggestion[] = [
  { icon: 'trending_up', title: '關注漲幅', text: '我關注的今天哪個漲最多？' },
  { icon: 'trending_down', title: '關注跌幅', text: '我關注的今天哪個跌最多？' },
  { icon: 'sell', title: '關注價格', text: '我關注的今天哪個最便宜？' },
]

/** Crop names on the visitor's 關注清單, sent with each question so the assistant can answer about them. */
function watchlistNames(): string[] {
  const list: unknown = getWatchlist()
  if (!Array.isArray(list)) return []
  return (list as WatchlistItem[])
    .map((item) => (typeof item?.cropName === 'string' ? item.cropName.trim() : ''))
    .filter(Boolean)
    .slice(0, MAX_WATCHLIST_NAMES)
}

/** Seasonal and healthy-basket pages: questions about this month's 當季 list. */
const SEASONAL_SUGGESTIONS: Suggestion[] = [
  { icon: 'eco', title: '當季盛產', text: '這個月盛產什麼？' },
  { icon: 'sell', title: '當季省錢', text: '當季蔬果今天哪個最便宜？' },
  { icon: 'trending_up', title: '當季走勢', text: '當季蔬果最近是漲還是跌？' },
]

const BASKET_SUGGESTIONS: Suggestion[] = [
  { icon: 'shopping_basket', title: '當季食材', text: '當季食材今天哪個最便宜？' },
  { icon: 'eco', title: '當季盛產', text: '這個月盛產什麼？' },
  { icon: 'storefront', title: '市場比價', text: '當季蔬果哪個市場最便宜？' },
]

/** One named market (台北一), not 全部市場 or 全國平均. */
function namedMarket(view: AssistantView): string | undefined {
  return view.market && !isAggregateMarket(view.market) ? view.market : undefined
}

function marketSuggestions(market: string): Suggestion[] {
  return [
    { icon: 'trending_up', title: '今日漲幅', text: `${market}今天哪些菜漲最多？` },
    { icon: 'trending_down', title: '今日跌幅', text: `${market}今天哪些菜跌最多？` },
    { icon: 'calendar_month', title: '休市日', text: `${market}這兩週哪天休市？` },
  ]
}

function restDaySuggestions(market: string): Suggestion[] {
  return [
    { icon: 'calendar_month', title: '休市日', text: `${market}這兩週哪天休市？` },
    { icon: 'event', title: '明天開市', text: `${market}明天有開市嗎？` },
    { icon: 'trending_up', title: '今日漲幅', text: `${market}今天哪些菜漲最多？` },
  ]
}

function suggestionsFor(view: AssistantView, followsCrops: boolean): Suggestion[] {
  if (view.page === 'watchlist') return WATCHLIST_SUGGESTIONS
  const subject = viewSubject(view)
  if (subject) {
    return [
      { icon: 'sell', title: '今日價格', text: `${subject}今天多少錢？` },
      { icon: 'storefront', title: '市場比價', text: `哪個市場的${subject}最便宜？` },
      { icon: 'trending_up', title: '近期走勢', text: `${subject}最近一個月是漲還是跌？` },
    ]
  }
  if (view.page === 'seasonal') return SEASONAL_SUGGESTIONS
  if (view.page === 'healthy-basket') return BASKET_SUGGESTIONS
  // 全部市場 on the insights page: offer the default market's calendar.
  if (view.page === 'insights') return restDaySuggestions(namedMarket(view) ?? '台北一')
  if (view.page === 'market') return marketSuggestions(namedMarket(view) ?? '台北一')
  return [
    followsCrops
      ? { icon: 'favorite', title: '我的關注', text: '我關注的今天哪個漲最多？' }
      : { icon: 'sell', title: '今日價格', text: '今天高麗菜多少錢？' },
    { icon: 'storefront', title: '市場比價', text: '香蕉哪個市場最便宜？' },
    { icon: 'trending_up', title: '近期走勢', text: '番茄最近是漲還是跌？' },
  ]
}

function Icon({ name, size = '1.25rem', className = '' }: { name: string; size?: string; className?: string }) {
  return (
    <span className={`material-symbols-outlined ${className}`} aria-hidden="true" style={{ fontSize: size }}>
      {name}
    </span>
  )
}

function BotAvatar() {
  return (
    <span className="assistant-avatar mt-0.5 flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full" aria-hidden="true">
      <Icon name="eco" size="1rem" />
    </span>
  )
}

/** The input grows to at most this many lines, then scrolls inside. */
const INPUT_MAX_LINES = 3
/** Show how many characters are left once this many or fewer remain. */
const CHARS_HINT_AT = 10

/**
 * Grow the input with its text: one line to start, INPUT_MAX_LINES at most.
 * The cap comes from the line height, so it stays three lines when the text is
 * enlarged. It does not rely on field-sizing, which Safari and Firefox lack.
 */
function autosize(el: HTMLTextAreaElement | null) {
  if (!el) return
  const style = window.getComputedStyle(el)
  const line = parseFloat(style.lineHeight) || 24
  const max = line * INPUT_MAX_LINES + (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, max)}px`
  el.style.overflowY = el.scrollHeight > max + 1 ? 'auto' : 'hidden'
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
  const charsLeft = Math.max(0, MAX_MESSAGE_LENGTH - input.length)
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

  // Size the input whenever its text changes (typing, pasting, clearing after
  // a send) and when the panel opens with text already in it.
  useLayoutEffect(() => {
    autosize(inputRef.current)
  }, [input, mounted])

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
        body: JSON.stringify({ message, history, view, watchlist: watchlistNames() }),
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
  const suggestions = suggestionsFor(view, watchlistNames().length > 0)

  return createPortal(
    <div className={`fixed inset-0 z-[110] flex items-end justify-center md:items-center md:p-6 ${open ? '' : 'pointer-events-none'}`}>
      <div ref={backdropRef} className="absolute inset-0 bg-black/45 backdrop-blur-[6px]" onClick={onClose} aria-hidden="true" />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="price-assistant-title"
        tabIndex={-1}
        inert={!open}
        className="assistant-sheet relative z-10 flex h-[88dvh] w-full flex-col overflow-hidden rounded-t-[28px] outline-none md:h-[min(720px,82vh)] md:max-w-[440px] md:rounded-[28px]"
      >
        {/* Header */}
        <header className="assistant-header relative px-4 pb-3 pt-2 md:pt-4">
          <div className="assistant-grabber mx-auto mb-2 h-1 w-9 rounded-full md:hidden" aria-hidden="true" />
          <div className="flex items-center gap-3">
            <span className="assistant-avatar flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-2xl" aria-hidden="true">
              <Icon name="eco" size="1.375rem" />
            </span>
            <div className="min-w-0 flex-1">
              <h2 id="price-assistant-title" className="assistant-title text-[15px] font-semibold leading-5 tracking-tight">
                農時價助理
              </h2>
              <p className="assistant-muted mt-0.5 flex items-center gap-1.5 text-[12px] leading-4">
                <span className="assistant-live-dot h-1.5 w-1.5 rounded-full" aria-hidden="true" />
                農業部批發行情 · 即時查詢
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="關閉農時價助理"
              className="assistant-icon-btn touch-target -mr-1.5 flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full"
            >
              <Icon name="close" size="1.375rem" />
            </button>
          </div>
          {label && (
            <p className="assistant-context mt-3 inline-flex max-w-full items-center gap-1.5 rounded-full py-1 pl-2 pr-3 text-[12px] font-medium leading-4">
              <Icon name="visibility" size="0.875rem" />
              <span className="truncate">正在看：{label}</span>
            </p>
          )}
        </header>

        {/* Conversation */}
        <div ref={listRef} className="assistant-thread flex-1 overflow-y-auto px-4 py-4" aria-live="polite">
          {entries.length === 0 ? (
            <div className="space-y-4">
              <div className="assistant-welcome rounded-3xl p-4">
                <p className="assistant-accent flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wider">
                  <Icon name="lightbulb" size="0.95rem" />
                  行情小幫手
                </p>
                <p className="mt-2 text-[15px] leading-6">{SCOPE_REPLY}</p>
              </div>
              <div role="group" aria-label="建議問題" className="space-y-2">
                <p className="assistant-muted px-1 text-[12px] font-medium">試試這樣問</p>
                {suggestions.map((suggestion) => (
                  <button
                    key={suggestion.text}
                    type="button"
                    onClick={() => void ask(suggestion.text)}
                    disabled={pending}
                    className="assistant-suggestion flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left disabled:opacity-50"
                  >
                    <span className="assistant-suggestion-icon flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl" aria-hidden="true">
                      <Icon name={suggestion.icon} size="1.125rem" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="assistant-muted block text-[11px] font-medium leading-4">{suggestion.title}</span>
                      <span className="block truncate text-[14px] leading-5">{suggestion.text}</span>
                    </span>
                    <Icon name="arrow_forward" size="1.125rem" className="assistant-muted" />
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {entries.map((entry) =>
                entry.role === 'user' ? (
                  <div key={entry.id} className="assistant-msg-in flex justify-end">
                    <p className="assistant-bubble-user max-w-[82%] whitespace-pre-line rounded-[20px] rounded-br-md px-3.5 py-2.5 text-[14px] leading-[1.6]">
                      {entry.text}
                    </p>
                  </div>
                ) : (
                  <div key={entry.id} className="assistant-msg-in flex items-start gap-2">
                    <BotAvatar />
                    <div className="min-w-0 max-w-[85%]">
                      <div
                        className={`whitespace-pre-line rounded-[20px] rounded-tl-md px-3.5 py-2.5 text-[14px] leading-[1.65] ${entry.error ? 'assistant-bubble-error flex items-start gap-2' : 'assistant-bubble-bot'}`}
                      >
                        {entry.error && <Icon name="error" size="1.125rem" className="mt-0.5 flex-shrink-0" />}
                        <span>{entry.text}</span>
                      </div>
                      {entry.sources && entry.sources.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          <span className="sr-only">依據農業部批發行情：</span>
                          {entry.sources.map((source, index) => {
                            const key = `${source.crop}-${source.date ?? ''}-${index}`
                            const href = cropPageHref(source.crop)
                            const label = (
                              <>
                                <Icon name="database" size="0.8rem" />
                                {source.crop}
                                {source.date && <span className="opacity-75">· {source.date}</span>}
                              </>
                            )
                            // Each crop opens its own page; the panel closes so the page shows.
                            return href ? (
                              <Link
                                key={key}
                                href={href}
                                prefetch={false}
                                onClick={onClose}
                                className="assistant-source assistant-source-link inline-flex min-h-7 items-center gap-1 rounded-full py-0.5 pl-2 pr-1.5 text-[11px] leading-4"
                              >
                                {label}
                                <span className="sr-only">行情頁</span>
                                <Icon name="chevron_right" size="0.85rem" />
                              </Link>
                            ) : (
                              <span key={key} className="assistant-source inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] leading-4">
                                {label}
                              </span>
                            )
                          })}
                          {entry.sources.length === 1 && cropPageHref(entry.sources[0].crop, true) && (
                            <Link
                              href={cropPageHref(entry.sources[0].crop, true) as string}
                              prefetch={false}
                              onClick={onClose}
                              className="assistant-trend-link inline-flex min-h-7 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium leading-4"
                            >
                              <Icon name="monitoring" size="0.85rem" />
                              看完整走勢
                            </Link>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                ),
              )}
              {pending && (
                <div className="assistant-msg-in flex items-start gap-2">
                  <BotAvatar />
                  <div className="assistant-bubble-bot flex items-center gap-2 rounded-[20px] rounded-tl-md px-3.5 py-3">
                    <span className="assistant-typing flex items-center gap-1" aria-hidden="true">
                      <span className="h-1.5 w-1.5 rounded-full" />
                      <span className="h-1.5 w-1.5 rounded-full" />
                      <span className="h-1.5 w-1.5 rounded-full" />
                    </span>
                    <span className="assistant-muted text-[13px]">查詢行情中…</span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Composer */}
        <form onSubmit={onSubmit} className="px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3" style={{ borderTop: '1px solid var(--as-line)' }}>
          <div className="assistant-composer flex items-end gap-2 rounded-[22px] p-1.5 pl-4">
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
              placeholder="問問今天的行情…"
              aria-label="輸入行情問題"
              aria-describedby={charsLeft <= CHARS_HINT_AT ? 'assistant-chars-left' : undefined}
              /* 16px on touch screens: iOS zooms the whole page into any field with smaller text. */
              className="min-h-10 flex-1 resize-none overflow-y-hidden bg-transparent py-2 text-[16px] leading-6 outline-none [@media(pointer:fine)]:text-[14px]"
            />
            <button
              type="submit"
              disabled={pending || !input.trim()}
              aria-label="送出問題"
              className="assistant-send flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full"
            >
              <Icon name="arrow_upward" size="1.25rem" />
            </button>
          </div>
          {charsLeft <= CHARS_HINT_AT && (
            <p
              id="assistant-chars-left"
              aria-live="polite"
              className={`mt-1.5 px-3 text-right text-[11px] font-semibold leading-4 tabular-nums ${charsLeft === 0 ? 'assistant-chars-full' : 'assistant-muted'}`}
            >
              {charsLeft === 0 ? `最多 ${MAX_MESSAGE_LENGTH} 字` : `還能打 ${charsLeft} 字`}
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-[11px] leading-4">
            {remainingToday !== undefined && (
              <span
                className={`assistant-quota inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${remainingToday > 0 ? '' : 'assistant-quota--empty'}`}
              >
                <Icon name={remainingToday > 0 ? 'check_circle' : 'schedule'} size="0.8rem" />
                {remainingToday > 0 ? `今天還可以問 ${remainingToday} 題` : '今天的提問次數已用完，明天再來'}
              </span>
            )}
            <span className="assistant-muted">價格為批發市場均價，非零售價 · 資料來源：農業部</span>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  )
}
