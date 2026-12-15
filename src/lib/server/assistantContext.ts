// Page data the price assistant reads besides one crop's prices: this month's
// 當季 list, a market's latest trading day as a whole, and a market's coming
// rest days. Each loader gives up quietly so a slow feed never sinks an answer.

import type { MarketOverview, MarketOverviewItem, RestDaysInfo } from '@/lib/assistantCore'
import { topMovers, type MarketCropItem } from '@/lib/marketSnapshot'
import { getSeasonalGuide } from '@/lib/produce'
import { withFetchBudget } from '@/lib/server/fetchBudget'
import { subtractDays, todayISO } from '@/lib/server/dateUtils'
import { loadMarketSnapshot } from '@/lib/server/marketSnapshot'
import { fetchMarketRestDays, fetchSeasonalCrops } from '@/lib/server/moa'

/** Shorter than a page's budget: the answer still has the model call to make. */
const CONTEXT_BUDGET_MS = 3000
/** Crops listed per part of a market overview. */
const OVERVIEW_ITEMS = 5
/** Below this many kilograms a few crates swing the average, as on the market page. */
const MIN_OVERVIEW_VOLUME = 1000
/** How far ahead rest days are listed. */
const REST_DAYS_AHEAD = 14
const MAX_NOTE_LENGTH = 20

/** This month's 當季 crops as the seasonal and healthy-basket pages show them. */
export async function loadSeasonalCropNames(): Promise<string[]> {
  const { crops } = await withFetchBudget(fetchSeasonalCrops(), CONTEXT_BUDGET_MS, { crops: [] }, 'assistant/fetchSeasonalCrops')
  const items = crops.length > 0 ? crops : getSeasonalGuide()
  return [...new Set(items.map((item) => item.cropName.trim()).filter(Boolean))]
}

function overviewItem(item: MarketCropItem): MarketOverviewItem {
  return { crop: item.name, avgPrice: item.avgPrice, changePct: item.changePct }
}

/** One market's latest trading day as a whole, or null when it has no recent trades. */
export async function loadMarketOverview(market: string): Promise<MarketOverview | null> {
  const snapshot = await withFetchBudget(loadMarketSnapshot(market), CONTEXT_BUDGET_MS, null, 'assistant/loadMarketSnapshot')
  if (!snapshot || snapshot.items.length === 0) return null
  const { up, down } = topMovers(snapshot.items, MIN_OVERVIEW_VOLUME, OVERVIEW_ITEMS)
  const traded = snapshot.items.filter((item) => item.volume >= MIN_OVERVIEW_VOLUME)
  const cheapest = [...traded].sort((a, b) => a.avgPrice - b.avgPrice).slice(0, OVERVIEW_ITEMS)
  return {
    market,
    date: snapshot.date,
    prevDate: snapshot.prevDate,
    up: up.map(overviewItem),
    down: down.map(overviewItem),
    cheapest: cheapest.map(overviewItem),
    // Already sorted by volume, largest first.
    busiest: snapshot.items.slice(0, OVERVIEW_ITEMS).map(overviewItem),
  }
}

function cleanNote(note: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex
  const text = (note ?? '').replace(/[\u0000-\u001f\u007f<>{}"`\\]/g, '').trim().slice(0, MAX_NOTE_LENGTH)
  return text || undefined
}

/** A market's announced rest days from today through the next two weeks. */
export async function loadRestDays(market: string): Promise<RestDaysInfo> {
  const from = todayISO()
  const to = subtractDays(from, -REST_DAYS_AHEAD)
  const failed = { items: [], error: 'timeout' }
  const result = await withFetchBudget(fetchMarketRestDays(market, from, to), CONTEXT_BUDGET_MS, failed, 'assistant/fetchMarketRestDays')
  if (result.error) return { market, from, to, days: [], lookupFailed: true }
  // The farm and fish feeds can both list a date; say it once.
  const byDate = new Map<string, Set<string>>()
  for (const item of result.items) {
    if (!item.date || item.date < from || item.date > to) continue
    const notes = byDate.get(item.date) ?? new Set<string>()
    const note = cleanNote(item.note)
    if (note) notes.add(note)
    byDate.set(item.date, notes)
  }
  const days = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, notes]) => (notes.size > 0 ? { date, note: [...notes].join('、') } : { date }))
  return { market, from, to, days }
}
