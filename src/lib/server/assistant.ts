import {
  asksAboutMarketOverall,
  asksAboutRestDays,
  asksAboutWatchlist,
  buildSystemPrompt,
  cropsForQuestion,
  fallbackAnswer,
  findCropsInText,
  findMarketInText,
  formatMarketOverview,
  formatRestDays,
  formatSnapshot,
  hasPriceData,
  leaksInstructions,
  localReply,
  looksLikePriceQuestion,
  marketOverviewAnswer,
  noDataReply,
  numbersBackedByData,
  parseModelReply,
  REST_DAYS_NEED_MARKET_REPLY,
  restDaysAnswer,
  SCOPE_REPLY,
  wantsSeasonalList,
  type AssistantReply,
  type AssistantRequest,
  type AssistantView,
  type CropSnapshot,
  type MarketOverview,
  type MarketQuote,
  type RestDaysInfo,
} from '@/lib/assistantCore'
import { CROP_BASE_INFO } from '@/lib/cropInfo'
import { COMMON_CROPS } from '@/lib/crops'
import { DEFAULT_MARKETS, isAggregateMarket } from '@/lib/constants'
import { MARKETS } from '@/lib/marketDirectory'
import { REGION_VALUE_PREFIX } from '@/lib/marketRegion'
import { summarizeHistory } from '@/lib/historySummary'
import { selectMoaCropRows } from '@/lib/moaCropNames'
import { getPriceUnit } from '@/lib/priceUnit'
import { getProduceCategory } from '@/lib/produceCategory'
import { loadMarketOverview, loadRestDays, loadSeasonalCropNames } from '@/lib/server/assistantContext'
import { fetchMarketData, fetchSearchRecords } from '@/lib/server/moa'
import { todayISO } from '@/lib/server/dateUtils'
import { makeLogger } from '@/lib/server/logger'
import { fetchOpenRouterWithFallback } from '@/lib/server/openrouter'

const logger = makeLogger('assistant')

/** Cheapest markets listed in the data block, plus the market the user is viewing. */
const MARKETS_IN_SNAPSHOT = 8
/** The whole answer, data lookups included, should fit in a Vercel function call. */
const MODEL_BUDGET_MS = 20_000

const KNOWN_CROPS: readonly string[] = [...new Set([...COMMON_CROPS, ...Object.keys(CROP_BASE_INFO)])]
const KNOWN_MARKETS: readonly string[] = [
  ...new Set([...DEFAULT_MARKETS.filter((market) => !isAggregateMarket(market)), ...MARKETS.map((market) => market.name)]),
]

/** A single named market, or '' for the national view (全部市場, 全國平均, a region). */
function historyMarket(market?: string): string {
  if (!market || isAggregateMarket(market) || market.startsWith(REGION_VALUE_PREFIX)) return ''
  return market
}

/** Loads one crop's latest quotes and one-month national (or market) history from the app's data layer. */
export async function loadCropSnapshot(crop: string, view: AssistantView, focusMarket?: string): Promise<CropSnapshot> {
  const category = getProduceCategory(crop)
  const marketType = view.marketType
    ?? (category === 'meat' ? 'meat' : category === 'seafood' ? 'seafood' : undefined)
  const scopeMarket = historyMarket(focusMarket ?? view.market)
  const snapshot: CropSnapshot = {
    crop,
    unit: getPriceUnit(crop, category),
    scope: scopeMarket || '全國',
    markets: [],
  }

  const [quotesResult, historyResult] = await Promise.allSettled([
    fetchSearchRecords({ cropName: crop, date: todayISO(), marketType: marketType ?? '' }),
    // History is only kept for the MOA produce feeds.
    marketType === 'meat' || marketType === 'seafood'
      ? Promise.resolve(null)
      : fetchMarketData(crop, scopeMarket, '1M'),
  ])

  // Both lookups failing (or failing quotes with no history to fall back on)
  // means the feed is down, which is not the same as this crop having no data.
  const quotesFailed = quotesResult.status === 'rejected' || Boolean(quotesResult.value.error)
  const historyUsable = historyResult.status === 'fulfilled'
    && historyResult.value !== null
    && !historyResult.value.error
  if (quotesFailed && !historyUsable) snapshot.lookupFailed = true

  if (quotesResult.status === 'fulfilled' && !quotesResult.value.error) {
    // Same row selection as /api/prices/markets: this crop's varieties only,
    // one row per market at its latest trading day, no 休市 placeholders.
    const rows = selectMoaCropRows(crop, quotesResult.value.records, (r) => r.cropName)
    const byMarket = new Map<string, MarketQuote>()
    for (const row of rows) {
      if (!row.marketName || !row.date || !(row.avgPrice > 0)) continue
      const existing = byMarket.get(row.marketName)
      if (!existing || row.date > existing.date) {
        byMarket.set(row.marketName, {
          marketName: row.marketName,
          avgPrice: row.avgPrice,
          // Unknown is not 0%: formatSnapshot says there is nothing to compare.
          priceChange: typeof row.priceChange === 'number' && Number.isFinite(row.priceChange) ? row.priceChange : null,
          date: row.date,
        })
      }
    }
    const sorted = [...byMarket.values()].sort((a, b) => a.avgPrice - b.avgPrice)
    const listed = sorted.slice(0, MARKETS_IN_SNAPSHOT)
    const viewed = scopeMarket ? sorted.find((quote) => quote.marketName === scopeMarket) : undefined
    if (viewed && !listed.includes(viewed)) listed.push(viewed)
    snapshot.markets = listed
  } else if (quotesResult.status === 'rejected') {
    logger.warn('quotes lookup failed', { crop })
  }

  if (historyResult.status === 'fulfilled' && historyResult.value && !historyResult.value.error) {
    const { observed, latest, previous, change } = summarizeHistory(historyResult.value.data)
    if (latest) snapshot.latest = { date: latest.date, avgPrice: latest.avgPrice }
    if (previous) snapshot.previous = { date: previous.date, avgPrice: previous.avgPrice }
    snapshot.change = change
    if (observed.length > 1) {
      const low = observed.reduce((min, point) => (point.avgPrice < min.avgPrice ? point : min))
      const high = observed.reduce((max, point) => (point.avgPrice > max.avgPrice ? point : max))
      snapshot.monthLow = { date: low.date, avgPrice: low.avgPrice }
      snapshot.monthHigh = { date: high.date, avgPrice: high.avgPrice }
    }
  } else if (historyResult.status === 'rejected') {
    logger.warn('history lookup failed', { crop })
  }

  return snapshot
}

function sourcesOf(snapshots: CropSnapshot[]): AssistantReply['sources'] {
  return snapshots.filter(hasPriceData).map((snapshot) => ({
    crop: snapshot.crop,
    date: snapshot.latest?.date ?? snapshot.markets[0]?.date,
  }))
}

/** The user's last question before this one, for a follow-up like "那下週呢". */
function lastUserQuestion(history: AssistantRequest['history']): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) if (history[i].role === 'user') return history[i].content
  return undefined
}

export async function answerPriceQuestion(request: AssistantRequest, apiKey: string | undefined): Promise<AssistantReply> {
  const { message, history, view, watchlist } = request
  const quick = localReply(message, watchlist)
  if (quick) return quick

  const named = findCropsInText(message, KNOWN_CROPS)
  // This month's 當季 list is read only when the question is about it.
  const seasonal = named.length === 0 && wantsSeasonalList(message, view, history) ? await loadSeasonalCropNames() : []
  const crops = cropsForQuestion(message, view, KNOWN_CROPS, history, watchlist, seasonal)
  // The crops looked up are this month's 當季 list rather than ones the user named.
  const usesSeasonal = crops.length > 0 && crops.every((crop) => seasonal.includes(crop))
  const focusMarket = findMarketInText(message, KNOWN_MARKETS)

  // A market named now, in the question this one follows up, or the page's own market.
  const previous = lastUserQuestion(history)
  const contextMarket = focusMarket
    ?? (previous ? findMarketInText(previous, KNOWN_MARKETS) : undefined)
    ?? (historyMarket(view.market) || undefined)
  const restAsked = asksAboutRestDays(message) || (previous !== undefined && asksAboutRestDays(previous) && crops.length === 0)
  if (restAsked && !contextMarket && crops.length === 0) return { text: REST_DAYS_NEED_MARKET_REPLY }
  const overviewAsked = crops.length === 0 && contextMarket !== undefined && asksAboutMarketOverall(message)

  const [snapshots, overview, restDays] = await Promise.all([
    Promise.all(crops.map((crop) => loadCropSnapshot(crop, view, focusMarket))),
    overviewAsked && contextMarket ? loadMarketOverview(contextMarket) : Promise.resolve<MarketOverview | null>(null),
    restAsked && contextMarket ? loadRestDays(contextMarket) : Promise.resolve<RestDaysInfo | null>(null),
  ])
  const withData = snapshots.filter(hasPriceData)
  const sources = sourcesOf(snapshots)

  const priceQuestion = looksLikePriceQuestion(message, KNOWN_CROPS)
    || (asksAboutWatchlist(message) && crops.length > 0)
    || usesSeasonal
  // Without the model, answer only questions that plainly ask about prices.
  const answerFromData = (): AssistantReply => {
    const parts: string[] = []
    if (crops.length > 0 && priceQuestion) {
      if (usesSeasonal) parts.push(`這個月農時價列出的當季作物：${crops.join('、')}。`)
      parts.push(fallbackAnswer(snapshots))
    }
    if (overview) parts.push(marketOverviewAnswer(overview))
    if (restDays) parts.push(restDaysAnswer(restDays))
    if (parts.length === 0 && overviewAsked && contextMarket) parts.push(`${contextMarket}最近沒有成交紀錄。`)
    return parts.length > 0 ? { text: parts.join('\n'), sources } : { text: SCOPE_REPLY }
  }

  if (!apiKey) return answerFromData()
  // Nothing to answer from: say so instead of letting the model fill the gap.
  if (crops.length > 0 && withData.length === 0 && priceQuestion && !overview && !restDays) return { text: noDataReply(snapshots) }

  const today = todayISO()
  const dataBlock = [
    ...withData.map(formatSnapshot),
    ...(overview ? [formatMarketOverview(overview)] : []),
    ...(restDays ? [formatRestDays(restDays)] : []),
  ].join('\n\n')
  // The list goes to the model only when this question, or the one it follows up, is about it.
  const aboutWatchlist = asksAboutWatchlist(message) || history.some((entry) => entry.role === 'user' && asksAboutWatchlist(entry.content))
  const systemPrompt = buildSystemPrompt({
    today,
    view,
    dataBlock,
    watchlist: aboutWatchlist ? watchlist : [],
    seasonal,
  })
  const firstUser = history.findIndex((entry) => entry.role === 'user')
  const dialogue = firstUser < 0 ? [] : history.slice(firstUser)

  try {
    const raw = await fetchOpenRouterWithFallback(apiKey, [
      { role: 'system', content: systemPrompt },
      ...dialogue,
      { role: 'user', content: message },
    ], { totalBudgetMs: MODEL_BUDGET_MS })
    const parsed = parseModelReply(raw)
    if (!parsed) throw new Error('ASSISTANT_REPLY_UNREADABLE')
    if (parsed.scope !== 'price') return { text: SCOPE_REPLY }
    if (!parsed.text) throw new Error('ASSISTANT_REPLY_EMPTY')
    if (leaksInstructions(parsed.text)) return { text: SCOPE_REPLY }
    // Every figure must come from the data; a made-up price is worse than the plain summary.
    if (!numbersBackedByData(parsed.text, `${dataBlock}\n${today}`)) throw new Error('ASSISTANT_REPLY_UNSUPPORTED_NUMBER')
    return { text: parsed.text, sources }
  } catch (error) {
    logger.warn('model reply failed, answering from data', {
      reason: error instanceof Error ? error.message : String(error),
    })
    return answerFromData()
  }
}
