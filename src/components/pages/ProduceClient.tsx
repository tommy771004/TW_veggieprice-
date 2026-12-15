'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { TrendChip } from '@/components/ui/TrendChip'
import dynamic from 'next/dynamic'

const PriceLineChart = dynamic(
  () => import('@/components/charts/PriceLineChart').then(m => ({ default: m.PriceLineChart })),
  {
    loading: () => <div className="h-56 rounded-xl bg-black/[0.03] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.05] animate-pulse flex items-center justify-center text-xs text-on-surface-variant opacity-60">圖表載入中…</div>,
    ssr: false,
  }
)
const VolumeBarChart = dynamic(
  () => import('@/components/charts/VolumeBarChart').then(m => ({ default: m.VolumeBarChart })),
  {
    loading: () => <div className="h-36 rounded-xl bg-black/[0.03] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.05] animate-pulse flex items-center justify-center text-xs text-on-surface-variant opacity-60">圖表載入中…</div>,
    ssr: false,
  }
)
import { SkeletonCard } from '@/components/ui/SkeletonCard'
import { CropIcon } from '@/components/ui/CropIcon'
import { QuoteRow } from '@/components/ui/QuoteRow'
import { formatPrice, getCropEmoji, subtractDays, todayISO } from '@/lib/utils'
import { toggleWatchlist, isInWatchlist } from '@/lib/watchlist'
import { triggerHaptic, hapticPatterns } from '@/lib/haptics'
import { getProduceCategory, type ProduceCategory } from '@/lib/produce'
import type {
  PricePeriod,
  MarketComparison,
  PriceHistoryPoint,
  TraceabilitySummaryItem,
  ProductCostInsight,
  CostSurveyFile,
  CropInfo,
} from '@/lib/types'
import Link from 'next/link'
import { ALL_MARKET_SENTINEL } from '@/lib/constants'
import { summarizeHistory } from '@/lib/historySummary'
import { getPriceUnit } from '@/lib/priceUnit'
import { getUserPreferences } from '@/lib/preferences'
import { usePublishAssistantView } from '@/lib/client/assistantView'
import { PRICE_TREND_ANCHOR } from '@/lib/cropLinks'
import {
  groupMarketsByRegion,
  hasMultipleRegions,
  isMarketRegion,
  resolveMarketRegion,
  type MarketRegion,
} from '@/lib/marketRegion'

const PERIODS: PricePeriod[] = ['1W', '1M', '3M']
/** Empty string = national view (scheme C: mean of markets' U/A/L). */
const NATIONAL_HISTORY_MARKET = ''

type CompareSort = 'asc' | 'desc' | 'change'
const COMPARE_SORT_OPTIONS: ReadonlyArray<{ value: CompareSort; label: string }> = [
  { value: 'asc', label: '均價 低 → 高' },
  { value: 'desc', label: '均價 高 → 低' },
  { value: 'change', label: '跌幅最大優先' },
]
/** 各區市場比價 shows this many markets before 「顯示全部」. */
const COMPARE_COLLAPSED_COUNT = 6

export function ProduceClient({
  cropName,
  category: categoryProp,
  initialMarkets,
  initialTraceability,
  initialCostInsight,
  initialCropInfo,
}: {
  cropName: string
  /** Category resolved server-side via MOA 種類代碼 (authoritative for flowers). */
  category?: ProduceCategory
  initialPrice?: number
  initialMarkets?: MarketComparison[]
  initialTraceability?: TraceabilitySummaryItem[]
  initialCostInsight?: ProductCostInsight | null
  initialCropInfo?: CropInfo | null
}) {
  // Prefer the server-resolved category; fall back to name-only when absent.
  const resolvedCategory = categoryProp ?? getProduceCategory(cropName)
  const router = useRouter()

  interface WeatherData {
    county: string
    temp: number | null
    humidity: number | null
    rainfall: number | null
  }

  const [weather, setWeather] = useState<WeatherData | null>(null)
  const [weatherLoading, setWeatherLoading] = useState(false)
  const [weatherError, setWeatherError] = useState('')
  const [enhancementsReady, setEnhancementsReady] = useState(false)

  const [period, setPeriod] = useState<PricePeriod>('1W')
  /** '' = 全國 (scheme C); specific market name = scheme B for that market. */
  const [historyMarket, setHistoryMarket] = useState(NATIONAL_HISTORY_MARKET)
  const [cropInfo, setCropInfo] = useState<CropInfo | null>(initialCropInfo ?? null)
  const [history, setHistory] = useState<PriceHistoryPoint[]>([])
  const [closedDays, setClosedDays] = useState<string[]>([])
  const [markets, setMarkets] = useState<MarketComparison[]>(initialMarkets ?? [])
  const [marketsLoaded, setMarketsLoaded] = useState(initialMarkets !== undefined)
  const [historyLoading, setHistoryLoading] = useState(true)
  const [marketsLoading, setMarketsLoading] = useState(false)
  const [traceabilityLoading, setTraceabilityLoading] = useState(false)
  const [costLoading, setCostLoading] = useState(false)
  const [infoLoading, setInfoLoading] = useState(false)

  const [streamingStatus, setStreamingStatus] = useState<'idle' | 'loading_chunks' | 'complete'>('idle')
  const [streamingProgress, setStreamingProgress] = useState(0)
  const [streamingTotal, setStreamingTotal] = useState(0)

  const [updatedAt, setUpdatedAt] = useState<string>('')
  const [inWatchlist, setInWatchlist] = useState(false)
  const [watchlistMessage, setWatchlistMessage] = useState('')
  const [historyError, setHistoryError] = useState('')
  const [marketsError, setMarketsError] = useState('')
  const [traceability, setTraceability] = useState<TraceabilitySummaryItem[]>(initialTraceability ?? [])
  const [costInsight, setCostInsight] = useState<ProductCostInsight | null>(initialCostInsight ?? null)
  const [costFiles, setCostFiles] = useState<CostSurveyFile[]>(initialCostInsight?.costFiles ?? [])
  const [reloadKey, setReloadKey] = useState(0)
  const [compareRegion, setCompareRegion] = useState<MarketRegion | ''>('')
  const [compareSort, setCompareSort] = useState<CompareSort>('asc')
  const [compareExpanded, setCompareExpanded] = useState(false)
  const [preferredMarket, setPreferredMarket] = useState('')
  // Lets the price assistant answer "this crop" with the market the chart shows.
  usePublishAssistantView({
    page: 'produce',
    crop: cropName,
    market: historyMarket || undefined,
    marketType: resolvedCategory === 'meat' ? 'meat' : resolvedCategory === 'seafood' ? 'seafood' : undefined,
  })

  // Preferences live in localStorage, so read them after hydration.
  useEffect(() => {
    setPreferredMarket(getUserPreferences().preferredMarket)
  }, [])
  const cropCode = `CROP_${cropName.split('').reduce((acc, c) => (acc * 31 + c.charCodeAt(0)) & 0xffff, 0).toString(16).toUpperCase().padStart(4, '0')}`

  useEffect(() => {
    setInWatchlist(isInWatchlist(cropCode))
  }, [cropCode])

  useEffect(() => {
    const markReady = () => setEnhancementsReady(true)
    const browserWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number
      cancelIdleCallback?: (id: number) => void
    }

    if (browserWindow.requestIdleCallback) {
      const idleId = browserWindow.requestIdleCallback(markReady, { timeout: 1500 })
      return () => browserWindow.cancelIdleCallback?.(idleId)
    }

    const timeoutId = window.setTimeout(markReady, 500)
    return () => window.clearTimeout(timeoutId)
  }, [])

  // Fetch History
  useEffect(() => {
    let active = true

    async function loadHistory() {
      setHistoryLoading(true)
      setHistory([])
      setUpdatedAt('')
      setHistoryError('')
      setStreamingStatus('idle')
      setStreamingProgress(0)
      setStreamingTotal(0)

      const todayStr = todayISO()
      function getDaysAgoISO(days: number): string {
        return subtractDays(todayStr, days)
      }

      function historyUrl(startDate: string, endDate: string): string {
        const params = new URLSearchParams({
          crop: cropName,
          startDate,
          endDate,
        })
        // Only attach market for single-market scheme B; national omits param.
        if (
          historyMarket &&
          historyMarket !== ALL_MARKET_SENTINEL &&
          historyMarket !== '全國平均'
        ) {
          params.set('market', historyMarket)
        }
        return `/api/prices/history?${params.toString()}`
      }

      try {
        const category = resolvedCategory
        if (category === 'meat') {
          const res = await fetch('/data/latest-livestock.json')
          if (!active) return
          if (!res.ok) throw new Error('查無肉品歷史資料')
          const json = await res.json()
          if (!active) return
          
          const lData = json.data || {}
          let points: any[] = []
          
          if (cropName.includes('豬')) {
            const grouped = (lData.pork || []).reduce((acc: any, curr: any) => {
              if (!acc[curr.TransDate]) acc[curr.TransDate] = []
              acc[curr.TransDate].push(curr)
              return acc
            }, {})
            points = Object.keys(grouped).map(k => {
              const items = grouped[k]
              const valid = items.filter((r: any) => r.TransNum_Total > 0 && r.TransNum_AvgPrice > 0)
              let avg = null, vol = null
              if (valid.length > 0) {
                const tv = valid.reduce((s: number, r: any) => s + r.TransNum_Total, 0)
                const tval = valid.reduce((s: number, r: any) => s + (r.TransNum_Total * r.TransNum_AvgPrice), 0)
                avg = tv > 0 ? (tval / tv) : 0
                vol = tv
              }
              const yy = parseInt(k.substring(0, 3)) + 1911
              const mm = k.substring(3, 5)
              const dd = k.substring(5, 7)
              return { date: `${yy}-${mm}-${dd}`, label: `${parseInt(mm)}/${parseInt(dd)}`, avgPrice: avg ? Math.round(avg * 10) / 10 : null, upperPrice: null, lowerPrice: null, volume: vol, isClosed: avg === null }
            })
          } else if (cropName.includes('蛋')) {
            points = (lData.egg_chicken || []).map((r: any) => {
              const iso = r.TransDate.replace(/\//g, '-')
              const [, mm, dd] = iso.split('-')
              const p = r.egg_Price ? parseFloat(r.egg_Price) : null
              return { date: iso, label: `${parseInt(mm)}/${parseInt(dd)}`, avgPrice: p, upperPrice: null, lowerPrice: null, volume: null, isClosed: p === null || isNaN(p) }
            })
          } else if (cropName.includes('白肉雞')) {
            points = (lData.egg_chicken || []).map((r: any) => {
              const iso = r.TransDate.replace(/\//g, '-')
              const [, mm, dd] = iso.split('-')
              const p = r.TaijinPrice_2_0kgup || r.TaijinPrice_1_75kg_1_95kg || r['TaijinPrice_2.0kgup'] || r['TaijinPrice_1.75kg_1.95kg']
              const pv = p ? parseFloat(p) : null
              return { date: iso, label: `${parseInt(mm)}/${parseInt(dd)}`, avgPrice: pv, upperPrice: null, lowerPrice: null, volume: null, isClosed: pv === null || isNaN(pv) }
            })
          } else if (cropName.includes('紅羽土雞')) {
            points = (lData.red_feather || []).map((r: any) => {
              const iso = r.TransDate.replace(/\//g, '-')
              const [, mm, dd] = iso.split('-')
              const p = r.RedFeather_C_M || r.RedFeather_N_M
              const pv = p ? parseFloat(p) : null
              return { date: iso, label: `${parseInt(mm)}/${parseInt(dd)}`, avgPrice: pv, upperPrice: null, lowerPrice: null, volume: null, isClosed: pv === null || isNaN(pv) }
            })
          } else if (cropName.includes('鵝')) {
            points = (lData.goose_duck || []).map((r: any) => {
              const iso = r.TransDate.replace(/\//g, '-')
              const [, mm, dd] = iso.split('-')
              const p = r.Goose_WR_TaijinPrice || r.Goose_TaijinPrice
              const pv = p && p !== '休市' ? parseFloat(p) : null
              return { date: iso, label: `${parseInt(mm)}/${parseInt(dd)}`, avgPrice: pv, upperPrice: null, lowerPrice: null, volume: null, isClosed: pv === null || isNaN(pv) }
            })
          } else if (cropName.includes('鴨')) {
            points = (lData.goose_duck || []).map((r: any) => {
              const iso = r.TransDate.replace(/\//g, '-')
              const [, mm, dd] = iso.split('-')
              const p = r.Duck_75D_TaijinPrice || r.Duck_TaijinPrice || r.Duck_M_TaijinPrice
              const pv = p && p !== '休市' ? parseFloat(p) : null
              return { date: iso, label: `${parseInt(mm)}/${parseInt(dd)}`, avgPrice: pv, upperPrice: null, lowerPrice: null, volume: null, isClosed: pv === null || isNaN(pv) }
            })
          } else if (cropName.includes('羊')) {
            const grouped = (lData.sheep || []).reduce((acc: any, curr: any) => {
              if (!acc[curr.transDate]) acc[curr.transDate] = []
              acc[curr.transDate].push(curr)
              return acc
            }, {})
            points = Object.keys(grouped).map(k => {
              const items = grouped[k]
              const valid = items.filter((r: any) => parseFloat(r.avgPrice) > 0)
              let avg = null, vol = null
              if (valid.length > 0) {
                const tv = valid.reduce((s: number, r: any) => s + (parseFloat(r.quantity) || 0), 0)
                const tval = valid.reduce((s: number, r: any) => s + (parseFloat(r.quantity) || 0) * parseFloat(r.avgPrice), 0)
                avg = tv > 0 ? (tval / tv) : 0
                vol = tv
              }
              const iso = k.replace(/\//g, '-')
              const [, mm, dd] = iso.split('-')
              return { date: iso, label: `${parseInt(mm)}/${parseInt(dd)}`, avgPrice: avg ? Math.round(avg * 10) / 10 : null, upperPrice: null, lowerPrice: null, volume: vol, isClosed: avg === null }
            })
          }

          const daysToSubtract = period === '1W' ? 7 : (period === '1M' ? 30 : 90)
          const startLimit = getDaysAgoISO(daysToSubtract)
          
          // Filter out points that are null or out of range, and sort chronologically
          const validPoints = points
            .filter(p => p.date >= startLimit && p.date <= todayStr && p.avgPrice !== null)
            .sort((a, b) => a.date.localeCompare(b.date))

          // If we only have 1 data point (e.g. pork dataset has only 1 snapshot day),
          // prepend a duplicate day before so Recharts can draw a beautiful flat trend line.
          if (validPoints.length === 1) {
            const single = validPoints[0]
            const prevDate = subtractDays(single.date, 1)
            const [, pM, pD] = prevDate.split('-')
            validPoints.unshift({
              ...single,
              isClosed: true,
              date: prevDate,
              label: `${parseInt(pM)}/${parseInt(pD)}`,
            })
          }

          if (validPoints.length === 0) throw new Error('查無近期交易資料')
          setHistory(validPoints)
          setClosedDays([]) // No closed day stripe clutter for meat/poultry products
          if (json.metadata?.lastUpdated) setUpdatedAt(json.metadata.lastUpdated)
          setStreamingStatus('complete')
          setHistoryLoading(false)
          return
        }

        if (period === '1W') {
          const startStr = getDaysAgoISO(7)
          const hRes = await fetch(historyUrl(startStr, todayStr))
          if (!active) return
          const json = await hRes.json()
          if (!active) return
          if (hRes.ok) {
            setHistory(json.data ?? [])
            setClosedDays(json.closedDays ?? [])
            if (json.updatedAt) setUpdatedAt(json.updatedAt)
            setStreamingStatus('complete')
          } else {
            throw new Error(json.error || '查無此作物的歷史資料')
          }
        } else if (period === '1M') {
          const startStr = getDaysAgoISO(30)
          const hRes = await fetch(historyUrl(startStr, todayStr))
          if (!active) return
          const json = await hRes.json()
          if (!active) return
          if (hRes.ok) {
            setHistory(json.data ?? [])
            setClosedDays(json.closedDays ?? [])
            if (json.updatedAt) setUpdatedAt(json.updatedAt)
            setStreamingStatus('complete')
          } else {
            throw new Error(json.error || '查無此作物的歷史資料')
          }
        } else if (period === '3M') {
          // Stage 1: Load 1 Month instant data
          const startStr30 = getDaysAgoISO(30)
          const hRes = await fetch(historyUrl(startStr30, todayStr))
          if (!active) return
          const json = await hRes.json()
          if (!active) return

          if (!hRes.ok) {
            throw new Error(json.error || '查無此作物的歷史資料')
          }

          let mergedData = [...(json.data ?? [])]
          let mergedClosed = [...(json.closedDays ?? [])]
          setHistory(mergedData)
          setClosedDays(mergedClosed)
          if (json.updatedAt) setUpdatedAt(json.updatedAt)

          // We loaded the first segment. loader disappears!
          setHistoryLoading(false)

          // Stage 2: Background fetch the remaining 60 days
          setStreamingStatus('loading_chunks')
          setStreamingTotal(1)
          setStreamingProgress(0)

          const startStrRemaining = getDaysAgoISO(90)
          const endStrRemaining = getDaysAgoISO(31)

          try {
            const hRes2 = await fetch(historyUrl(startStrRemaining, endStrRemaining))
            if (!active) return
            const json2 = await hRes2.json()
            if (!active) return

            if (hRes2.ok) {
              const prevPoints = json2.data ?? []
              const prevClosed = json2.closedDays ?? []

              // Merge and sort
              const uniqueDataMap = new Map<string, PriceHistoryPoint>()
              mergedData.concat(prevPoints).forEach(item => {
                uniqueDataMap.set(item.date, item)
              })
              const finalData = Array.from(uniqueDataMap.values()).sort((a, b) => a.date.localeCompare(b.date))
              const finalClosed = Array.from(new Set([...mergedClosed, ...prevClosed])).sort()

              setHistory(finalData)
              setClosedDays(finalClosed)
              setStreamingProgress(1)
            }
          } catch (e) {
            console.error('Failed to stream 3M chunk', e)
          } finally {
            if (active) setStreamingStatus('complete')
          }
        }
      } catch (err: any) {
        if (active) {
          setHistory([])
          setClosedDays([])
          setUpdatedAt('')
          setHistoryError(err.message || '目前無法取得歷史走勢資料')
        }
      } finally {
        if (active) setHistoryLoading(false)
      }
    }
    loadHistory()
    return () => {
      active = false
    }
  }, [cropName, resolvedCategory, period, historyMarket, reloadKey])

  useEffect(() => {
    if (!enhancementsReady) return
    if (initialMarkets && reloadKey === 0) return
    let active = true
    async function loadMarkets() {
      setMarketsLoading(true)
      setMarketsLoaded(false)
      setMarketsError('')
      const category = resolvedCategory
      const st = category === 'fruit' ? 'Fruit'
        : category === 'meat' ? 'meat'
        : category === 'seafood' ? 'seafood'
        : category === 'flower' ? 'Flower'
        : 'Veg'
      try {
        const mRes = await fetch(`/api/prices/markets?crop=${encodeURIComponent(cropName)}&type=${st}`)
        const marketsJson = await mRes.json()
        if (!active) return
        if (mRes.ok) {
          setMarkets(marketsJson)
        } else {
          setMarkets([])
          setMarketsError(marketsJson.error || '目前無法載入市場比價資料')
        }
      } catch {
        if (!active) return
        setMarkets([])
        setMarketsError('目前無法載入市場比價資料')
      } finally {
        if (active) {
          setMarketsLoading(false)
          setMarketsLoaded(true)
        }
      }
    }
    loadMarkets()
    return () => { active = false }
  }, [cropName, resolvedCategory, reloadKey, initialMarkets, enhancementsReady])

  useEffect(() => {
    if (!enhancementsReady) return
    if (initialTraceability && reloadKey === 0) return
    let active = true
    async function loadTraceability() {
      setTraceabilityLoading(true)
      try {
        const traceRes = await fetch(`/api/prices/traceability?crop=${encodeURIComponent(cropName)}&limit=5`)
        const traceJson = await traceRes.json()
        if (!active) return
        if (traceRes.ok) {
          setTraceability((traceJson.items ?? []) as TraceabilitySummaryItem[])
        } else {
          setTraceability([])
        }
      } catch {
        if (!active) return
        setTraceability([])
      } finally {
        if (active) setTraceabilityLoading(false)
      }
    }
    loadTraceability()
    return () => { active = false }
  }, [cropName, reloadKey, initialTraceability, enhancementsReady])

  useEffect(() => {
    if (!enhancementsReady) return
    if (initialCostInsight && reloadKey === 0) return
    let active = true
    async function loadCost() {
      setCostLoading(true)
      try {
        const costRes = await fetch(`/api/prices/cost?crop=${encodeURIComponent(cropName)}`)
        const costJson = await costRes.json()
        if (!active) return
        if (costRes.ok) {
          setCostInsight((costJson.insight ?? null) as ProductCostInsight | null)
          setCostFiles((costJson.insight?.costFiles ?? []) as CostSurveyFile[])
        } else {
          setCostInsight(null)
          setCostFiles([])
        }
      } catch {
        if (!active) return
        setCostInsight(null)
        setCostFiles([])
      } finally {
        if (active) setCostLoading(false)
      }
    }
    loadCost()
    return () => { active = false }
  }, [cropName, reloadKey, initialCostInsight, enhancementsReady])

  useEffect(() => {
    if (!enhancementsReady) return
    // SSR already supplied a curated intro (or explicit null) on first paint.
    if (reloadKey === 0 && initialCropInfo !== undefined) return
    let active = true
    async function loadInfo() {
      setInfoLoading(true)
      try {
        const infoRes = await fetch(`/api/produce/info?crop=${encodeURIComponent(cropName)}`)
        const infoJson = await infoRes.json()
        if (!active) return
        // 404 / error → no curated intro; hide the brief card (no placeholders).
        setCropInfo(infoRes.ok ? (infoJson as CropInfo) : null)
      } catch {
        if (!active) return
        setCropInfo(null)
      } finally {
        if (active) setInfoLoading(false)
      }
    }
    loadInfo()
    return () => { active = false }
  }, [cropName, reloadKey, initialCropInfo, enhancementsReady])

  useEffect(() => {
    if (!enhancementsReady) return
    let active = true
    async function fetchWeather(origin: string) {
      if (!origin || origin === '台灣各地') return
      setWeatherLoading(true)
      setWeatherError('')
      setWeather(null)
      try {
        const res = await fetch(`/api/weather?county=${encodeURIComponent(origin)}`)
        const json = await res.json()
        if (!active) return
        if (res.ok) {
          setWeather(json as WeatherData)
        } else {
          setWeatherError(json.error || '無法取得氣象資料')
        }
      } catch (err) {
        if (!active) return
        setWeatherError('取得氣象資料失敗')
      } finally {
        if (active) setWeatherLoading(false)
      }
    }
    
    if (cropInfo?.origin) {
      fetchWeather(cropInfo.origin)
    }
    return () => { active = false }
  }, [cropInfo?.origin, enhancementsReady, reloadKey])

  const { observed: validHistory, latest, previous, change: priceChange } = summarizeHistory(history)
  const latestPrice = historyLoading ? 0 : latest?.avgPrice ?? 0
  const priceUnit = getPriceUnit(cropName, resolvedCategory)
  const avgCost = costInsight?.avgCostPerKg ?? null
  const costGap = avgCost !== null && latestPrice > 0 ? latestPrice - avgCost : null
  const compareMax = Math.max(latestPrice, avgCost ?? 0, 1)
  // Only show markets that actually traded today; a row of "$0.0" reads as broken/free.
  const pricedMarkets = markets.filter((m) => m.avgPrice > 0)
  // National first, then priced markets for scheme B filter chips.
  const historyMarketOptions: string[] = [
    NATIONAL_HISTORY_MARKET,
    ...pricedMarkets.map((m) => m.marketName),
  ]
  const pricedMarketGroups = groupMarketsByRegion(pricedMarkets.map((m) => m.marketName))
  const showMarketRegionGroups = hasMultipleRegions(pricedMarketGroups)
  // Trend scope shortcuts: 全國 plus the user's preferred market when it traded.
  const quickHistoryMarkets = [
    NATIONAL_HISTORY_MARKET,
    ...(preferredMarket && pricedMarkets.some((m) => m.marketName === preferredMarket) ? [preferredMarket] : []),
  ]
  const compareRegionOptions = pricedMarketGroups.flatMap((group) => (isMarketRegion(group.region) ? [group.region] : []))
  const activeCompareRegion = compareRegion && compareRegionOptions.includes(compareRegion) ? compareRegion : ''
  const comparedMarkets = pricedMarkets
    .filter((m) => !activeCompareRegion || resolveMarketRegion(m.marketName) === activeCompareRegion)
    .toSorted((a, b) => {
      if (compareSort === 'desc') return b.avgPrice - a.avgPrice
      if (compareSort === 'change') return a.priceChange - b.priceChange
      return a.avgPrice - b.avgPrice
    })
  const visibleComparedMarkets = compareExpanded ? comparedMarkets : comparedMarkets.slice(0, COMPARE_COLLAPSED_COUNT)
  const cheapestMarket = comparedMarkets.reduce<MarketComparison | null>((lo, m) => (!lo || m.avgPrice < lo.avgPrice ? m : lo), null)
  const priciestMarket = comparedMarkets.reduce<MarketComparison | null>((hi, m) => (!hi || m.avgPrice > hi.avgPrice ? m : hi), null)
  const showCostCard = costLoading || (costInsight !== null && avgCost !== null) || costFiles.length > 0
  const showMarketCard = marketsLoading || marketsLoaded || Boolean(marketsError)
  const showTraceabilityCard = traceabilityLoading || traceability.length > 0
  const cropCategory = resolvedCategory
  const cropCategoryLabel = cropCategory === 'fruit'
    ? '水果類'
    : cropCategory === 'mushroom'
      ? '菇類'
      : cropCategory === 'meat'
        ? '肉類'
        : cropCategory === 'seafood'
          ? '海鮮類'
          : cropCategory === 'flower'
            ? '花卉類'
            : '蔬菜類'
  const searchType = cropCategory === 'fruit' ? 'Fruit'
    : cropCategory === 'meat' ? 'meat'
    : cropCategory === 'seafood' ? 'seafood'
    : cropCategory === 'flower' ? 'Flower'
    : 'Veg'
  const categoryHubHref = ['vegetable', 'fruit', 'mushroom', 'flower'].includes(cropCategory)
    ? `/produce/category/${cropCategory}`
    : `/search?q=${encodeURIComponent(cropName)}&type=${searchType}`
  const displayAlias = cropName.replace(/（.*）|\(.*\)/g, '').trim()
  const historyWindowLabel = period === '1W' ? '近 7 日' : period === '1M' ? '近 30 日' : '近 90 日'
  const historyScopeLabel = historyMarket || '全國均價'
  const heroSummaryCards = [
    {
      label: '觀察週期',
      value: historyWindowLabel,
      meta: `${history.length} 筆走勢點`,
    },
    {
      label: '比價市場',
      value: marketsLoading ? '讀取中' : `${markets.length} 處`,
      meta: marketsError ? '比價資料暫時不可用' : '跨市場同步比對',
    },
    {
      label: '成本差額',
      value: costGap === null ? '—' : `${costGap >= 0 ? '+' : ''}${costGap.toFixed(1)}`,
      meta: costGap === null ? '等待成本資料' : '元 / 公斤',
    },
  ]
  const fieldNoteRows = cropInfo
    ? [
        { label: '特徵', value: cropInfo.feature },
        { label: '產季', value: cropInfo.season },
        { label: '主要產地', value: cropInfo.origin },
      ]
    : []

  // Whether the loaded history dataset includes upper/lower price columns
  const hasHistoryRangeData = history.some((d) => d.upperPrice != null)
  const [showPriceRange, setShowPriceRange] = useState(false)
  const [showFieldNotes, setShowFieldNotes] = useState(false)
  const [heroCardCollapsed, setHeroCardCollapsed] = useState(false)

  function handleToggleWatchlist() {
    // emoji retained only for WatchlistItem data shape; UI renders via <CropIcon>.
    try {
      const added = toggleWatchlist({ cropCode, cropName, emoji: getCropEmoji(cropName) })
      setInWatchlist(added)
      setWatchlistMessage(added ? `已關注「${cropName}」，可至關注清單查看。` : `已取消關注「${cropName}」。`)
      triggerHaptic(added ? hapticPatterns.success : hapticPatterns.toggle)
    } catch {
      setWatchlistMessage('無法儲存關注設定，請確認瀏覽器允許本機儲存後重試。')
    }
  }

  function handleBack() {
    if (window.history.length > 1) {
      router.back()
      return
    }
    router.push(categoryHubHref)
  }

  return (
    <div className="home-dashboard-shell pb-section-gap">
      <div className="px-section-margin py-section-gap">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={handleBack}
              aria-label={`返回${cropCategoryLabel}行情`}
              className="w-11 h-11 flex items-center justify-center rounded-full text-primary dark:text-primary-fixed hover:bg-surface-container transition-colors border border-white/40 bg-white/60 backdrop-blur-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70 focus-visible:ring-offset-2"
            >
              <span className="material-symbols-outlined" aria-hidden="true">arrow_back</span>
            </button>
            <nav aria-label="目前位置" className="hidden sm:flex items-center gap-1.5 text-body-sm min-w-0">
              <Link href={categoryHubHref} className="text-primary dark:text-primary-fixed hover:text-on-surface transition-colors truncate focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70 focus-visible:ring-offset-2 rounded">
                {cropCategoryLabel}行情
              </Link>
              <span className="material-symbols-outlined text-on-surface-variant" aria-hidden="true" style={{ fontSize: '1rem' }}>
                chevron_right
              </span>
              <span aria-current="page" className="text-on-surface-variant truncate max-w-[16rem]">{cropName}</span>
            </nav>
          </div>
          <div className="flex flex-wrap gap-2 justify-end">
            <span className="market-status-chip">{cropCategoryLabel}</span>
            <span className="market-status-chip">{historyWindowLabel}</span>
            <button
              type="button"
              onClick={handleToggleWatchlist}
              aria-pressed={inWatchlist}
              className={`market-status-chip transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70 focus-visible:ring-offset-2 ${inWatchlist ? 'market-status-chip--critical' : ''}`}
            >
              <span
                aria-hidden="true"
                className="material-symbols-outlined text-base"
                style={{ fontVariationSettings: inWatchlist ? "'FILL' 1" : "'FILL' 0" }}
              >
                favorite
              </span>
              {inWatchlist ? '已加入關注' : '加入關注'}
            </button>
          </div>
        </div>
      </div>

      <p role="status" aria-live="polite" className="px-section-margin text-body-sm text-on-surface-variant">{watchlistMessage}</p>
      <div className="px-section-margin space-y-section-gap">
        <section className="home-market-stage -mx-section-margin px-section-margin py-2 md:py-3">
          <div className="market-signal-tape mb-4" aria-hidden="true">
            <span>PRODUCE DETAIL</span>
            <span>WHOLESALE TREND</span>
            <span>TAIWAN ORIGIN</span>
            <span>MARKET NOTEBOOK</span>
          </div>

          <div className="section-heading-row mb-4">
            <div>
              <p className="section-kicker">Produce focus</p>
              <button
                type="button"
                onClick={() => setHeroCardCollapsed((v) => !v)}
                aria-expanded={!heroCardCollapsed}
                aria-controls="produce-hero-card"
                className="flex items-center gap-2 group text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70 focus-visible:ring-offset-2 rounded"
              >
                <h1 className="text-headline-lg font-black text-on-surface">{cropName}價格今日行情</h1>
                <span
                  className="material-symbols-outlined text-on-surface-variant transition-transform duration-300 group-hover:text-on-surface"
                  style={{
                    fontSize: '24px',
                    transform: heroCardCollapsed ? 'rotate(0deg)' : 'rotate(180deg)',
                  }}
                  aria-hidden="true"
                >
                  expand_more
                </span>
              </button>
              <p className="text-body-sm text-on-surface-variant mt-1 max-w-2xl">
                從單品均價、量能、產地與成本一起看，判斷今天這個作物是在穩定區、熱區，還是波動區。
              </p>
              {/* Always rendered (hidden until the history fetch returns) so its line doesn't push the hero card down (CLS). */}
              <p
                className={`text-label-sm text-on-surface-variant flex items-center gap-1 mt-1.5 ${updatedAt ? '' : 'invisible'}`}
                aria-hidden={updatedAt ? undefined : true}
              >
                <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: '14px' }}>update</span>
                資料擷取時間：<span suppressHydrationWarning>{updatedAt ? new Date(updatedAt).toLocaleString('zh-TW', {
                  timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
                }) : '--'}</span>
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <span className="market-status-chip">{displayAlias}</span>
              {avgCost !== null && <span className="market-status-chip">成本樣本 {costInsight?.sampleSize ?? 0} 筆</span>}
              {historyError && <span className="market-status-chip market-status-chip--warm">歷史資料部分受限</span>}
            </div>
          </div>

          <div id="produce-hero-card" className="home-hero-card rounded-3xl overflow-hidden">
            {heroCardCollapsed ? (
              <div className="px-6 py-4 flex items-center gap-4">
                <div className="w-12 h-12 rounded-full bg-white/10 border border-white/10 flex items-center justify-center shadow-lg shrink-0">
                  <CropIcon name={cropName} className="w-7 h-7" />
                </div>
                <div className="min-w-0 flex-1 flex items-center gap-3 flex-wrap">
                  <span className="market-status-chip market-status-chip--hero">{cropCategoryLabel}</span>
                  <span className="text-2xl leading-none font-black tabular-nums tracking-tight text-[#fcd34d]">
                    {latestPrice > 0 ? `$${formatPrice(latestPrice)}` : '--'}
                  </span>
                  <span className="text-label-sm text-white/60">{priceUnit} · {latest?.date ?? '尚無報價'}</span>
                  {priceChange !== null && latestPrice > 0 ? <TrendChip change={priceChange} /> : null}
                </div>
              </div>
            ) : (
            <div className="px-6 pt-6 pb-5 grid gap-5 lg:grid-cols-[minmax(0,1.15fr)_19rem]">
              <div className="min-w-0 space-y-5">
                <div className="flex items-center gap-4">
                  <div className="shrink-0 w-16 h-16 sm:w-24 sm:h-24 rounded-full bg-white/10 border border-white/10 flex items-center justify-center shadow-lg">
                    <CropIcon name={cropName} className="w-10 h-10 sm:w-14 sm:h-14" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap gap-2 mb-2">
                      <span className="market-status-chip market-status-chip--hero">{cropCategoryLabel}</span>
                      <span className="market-status-chip market-status-chip--hero">{displayAlias}</span>
                    </div>
                    <p className="text-label-sm tracking-[0.16em] uppercase font-semibold mb-2 text-white/65">
                      最近有效報價 · {priceUnit}
                    </p>
                    <div className="flex items-end gap-3 flex-wrap">
                      <span className="text-5xl sm:text-6xl leading-none font-black tabular-nums tracking-tight text-[#fcd34d]">
                        {latestPrice > 0 ? `$${formatPrice(latestPrice)}` : '--'}
                      </span>
                      {priceChange !== null && latestPrice > 0 ? (
                        <div className="pb-1.5">
                          <TrendChip change={priceChange} />
                        </div>
                      ) : historyLoading ? (
                        // Same-size stand-in while history loads: on phones the chip wraps
                        // to its own line, and appearing late would grow the card (CLS).
                        <div className="pb-1.5 invisible" aria-hidden="true">
                          <TrendChip change={0} />
                        </div>
                      ) : null}
                    </div>
                    {/* Two lines reserved: the loading text is one line, the loaded summary wraps to two. */}
                    <p className="mt-3 text-body-sm text-white/70 max-w-xl min-h-[2lh]">
                      {historyLoading ? '正在取得報價…' : latest ? `${historyScopeLabel} · 報價日期 ${latest.date}${previous ? ` · 漲跌相較 ${previous.date}` : ' · 尚無前次報價可比較'}` : '此區間尚無有效報價，請重試或查看較長區間。'}
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2.5">
                    {heroSummaryCards.map((card) => (
                      <div
                        key={card.label}
                        className="market-pulse-chip market-pulse-chip--hero"
                      >
                        <span>{card.label}</span>
                        <strong>{card.value}</strong>
                        <small>{card.meta}</small>
                      </div>
                    ))}
                </div>
              </div>

              {/* 產地與生長背景：僅在有策展簡介時顯示，不塞硬編碼預設 */}
              {fieldNoteRows.length > 0 ? (
              <div className="hidden lg:block">
                <div className={`hero-info-card space-y-3.5 ${showFieldNotes ? 'h-[230px] flex flex-col justify-center' : ''}`}>
                  <button
                    type="button"
                    onClick={() => setShowFieldNotes((v) => !v)}
                    aria-expanded={showFieldNotes}
                    aria-controls="produce-field-notes"
                    className="w-full flex items-center justify-between gap-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
                  >
                    <p className="text-label-sm font-bold tracking-wider text-white/65 uppercase">產地與生長背景</p>
                    <span aria-hidden="true" className="material-symbols-outlined text-white/50" style={{ fontSize: '18px' }}>
                      {showFieldNotes ? 'expand_less' : 'expand_more'}
                    </span>
                  </button>
                  <div id="produce-field-notes" className="space-y-3" hidden={!showFieldNotes}>
                      {fieldNoteRows.map((note) => (
                        <div key={note.label} className="bg-white/5 border border-white/5 rounded-2xl p-2.5 flex flex-col">
                          <span className="text-2xs font-semibold text-white/60">{note.label}</span>
                          <strong className="text-body-sm font-bold text-white mt-0.5">{note.value}</strong>
                        </div>
                      ))}
                  </div>
                </div>
              </div>
              ) : null}
            </div>
            )}
          </div>
        </section>

        <section className="grid gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(18rem,0.85fr)]">
          <div id={PRICE_TREND_ANCHOR} className="section-shell scroll-mt-24">
            <div className="flex justify-between items-start sm:items-center flex-col sm:flex-row gap-4 mb-6">
              <div className="flex flex-col gap-1">
                <p className="section-kicker">Trend desk</p>
                <h2 className="text-headline-md font-semibold text-on-surface">價格趨勢</h2>
                <p className="text-body-sm text-on-surface-variant">
                  觀察 {cropName}（{historyScopeLabel}）在 {historyWindowLabel} 的均價變化與休市補點。
                  {historyMarket
                    ? ' 顯示該市場本身的上/中/下價。'
                    : ' 全國視角為各市場上/均/下價之平均。'}
                </p>
                {streamingStatus === 'loading_chunks' && (
                  <div role="status" aria-live="polite" className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-primary/10 border border-primary/20 text-primary dark:text-primary-fixed text-label-sm font-medium animate-pulse self-start transition-opacity duration-300">
                    <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-primary" />
                    <span>串流載入歷史中… ({streamingProgress}/{streamingTotal})</span>
                  </div>
                )}
                {hasHistoryRangeData && (
                  <button
                    type="button"
                    onClick={() => setShowPriceRange((v) => !v)}
                    aria-pressed={showPriceRange}
                    className={`inline-flex items-center gap-1 self-start px-2.5 py-0.5 rounded-full text-label-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70 focus-visible:ring-offset-2 ${
                      showPriceRange
                        ? 'bg-primary/12 text-primary dark:bg-primary-fixed/15 dark:text-primary-fixed dark:border-primary-fixed/30 border border-primary/30'
                        : 'bg-surface-container text-on-surface-variant border border-outline-variant/40 hover:bg-surface-container-high'
                    }`}
                  >
                    <span aria-hidden="true" className="material-symbols-outlined" style={{ fontSize: '13px', lineHeight: 1 }}>
                      {showPriceRange ? 'visibility' : 'visibility_off'}
                    </span>
                    上/下價區間
                  </button>
                )}
              </div>
              <div className="order-first sm:order-none flex bg-surface-container-high rounded-full p-1 gap-0.5 self-end sm:self-auto scroll-mb-[calc(5.5rem+env(safe-area-inset-bottom))]">
                {PERIODS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setPeriod(p)}
                    aria-pressed={period === p}
                    className={`px-3 py-1 rounded-full text-label-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70 focus-visible:ring-offset-2 ${
                      period === p
                        ? 'bg-white text-primary dark:text-on-primary-fixed shadow-sm'
                        : 'text-on-surface-variant hover:bg-white/50'
                    }`}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>

            {historyMarketOptions.length > 1 && cropCategory !== 'meat' && cropCategory !== 'seafood' ? (
              <div className="flex flex-wrap items-center gap-1.5 mb-4" role="group" aria-label="歷史走勢市場範圍">
                {quickHistoryMarkets.map((market) => {
                  const label = market || '全國'
                  const selected = historyMarket === market
                  return (
                    <button
                      key={label}
                      type="button"
                      onClick={() => setHistoryMarket(market)}
                      aria-pressed={selected}
                      className={`px-2.5 py-1 rounded-full text-label-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70 focus-visible:ring-offset-2 ${
                        selected
                          ? 'bg-primary text-white shadow-sm'
                          : 'bg-surface-container text-on-surface-variant border border-outline-variant/40 hover:bg-surface-container-high'
                      }`}
                    >
                      {market && market === preferredMarket ? `常用：${label}` : label}
                    </button>
                  )
                })}
                <label className="relative inline-flex items-center">
                  <span className="sr-only">選擇走勢市場</span>
                  <select
                    value={quickHistoryMarkets.includes(historyMarket) ? '' : historyMarket}
                    onChange={(e) => { if (e.target.value) setHistoryMarket(e.target.value) }}
                    className={`appearance-none pl-2.5 pr-7 py-1 rounded-full text-label-sm font-medium border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70 focus-visible:ring-offset-2 ${
                      quickHistoryMarkets.includes(historyMarket)
                        ? 'bg-surface-container text-on-surface-variant border-outline-variant/40'
                        : 'bg-primary text-white border-primary shadow-sm'
                    }`}
                  >
                    <option value="" disabled>其他市場</option>
                    {showMarketRegionGroups
                      ? pricedMarketGroups.map((group) => (
                          <optgroup key={group.region} label={group.region}>
                            {group.markets.map((name) => <option key={name} value={name}>{name}</option>)}
                          </optgroup>
                        ))
                      : historyMarketOptions.filter(Boolean).map((name) => <option key={name} value={name}>{name}</option>)}
                  </select>
                  <span aria-hidden="true" className="material-symbols-outlined pointer-events-none absolute right-1.5" style={{ fontSize: '16px' }}>expand_more</span>
                </label>
              </div>
            ) : null}

            {historyLoading ? (
              <div className="skeleton h-56 rounded-xl" />
            ) : validHistory.length === 0 ? (
              <div
                role={historyError ? 'alert' : 'status'}
                aria-live="polite"
                className="flex flex-col items-center justify-center h-56 text-on-surface-variant gap-3"
              >
                <span className="text-5xl" aria-hidden="true">🧺</span>
                <p className="text-body-md font-semibold">{historyError || '此區間無有效報價，無法判定是否休市；請重試或改看較長區間'}</p>
                <button
                  type="button"
                  onClick={() => setReloadKey((value) => value + 1)}
                  className="text-primary dark:text-primary-fixed text-label-bold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70 focus-visible:ring-offset-2 rounded"
                >
                  重新載入
                </button>
                {period !== '3M' && <button type="button" className="min-h-11 px-4 rounded-xl border border-outline-variant text-primary" onClick={() => setPeriod('3M')}>查看近 90 日</button>}
              </div>
            ) : (
              <PriceLineChart
                data={history}
                priceUnit={priceUnit}
                closedDays={closedDays}
                height={220}
                showPriceRange={showPriceRange}
                ariaLabel={`${cropName} ${historyScopeLabel} ${historyWindowLabel}價格趨勢`}
              />
            )}
          </div>

          <div className="section-shell">
            <div className="section-heading-row gap-3 mb-4">
              <div>
                <p className="section-kicker">Volume pulse</p>
                <h2 className="text-headline-md font-semibold text-on-surface">交易量節奏</h2>
                <p className="text-body-sm text-on-surface-variant mt-1">
                  近 14 筆成交量，用來看市場熱度是不是跟價格同步。
                </p>
              </div>
            </div>

            {historyLoading ? (
              <div className="skeleton h-36 rounded-xl" />
            ) : validHistory.length === 0 ? (
              <div role="status" aria-live="polite" className="h-36 flex items-center justify-center text-body-sm text-on-surface-variant">
                目前沒有可顯示的交易量資料
              </div>
            ) : (
              <VolumeBarChart
                data={history.slice(-14)}
                height={156}
                ariaLabel={`${cropName} 近 14 筆交易量`}
              />
            )}
          </div>
        </section>

        {(() => {
          const hasOriginWeather = Boolean(
            cropInfo?.origin && cropInfo.origin !== '台灣各地' && !cropInfo.origin.includes('進口'),
          )
          const showCropBrief = infoLoading || Boolean(cropInfo)
          if (!showCropBrief && !hasOriginWeather) return null
          return (
        <section className={`grid gap-4 ${showCropBrief && hasOriginWeather ? 'lg:grid-cols-2' : ''}`}>
          {showCropBrief ? (
          <div className="section-shell">
            <div className="section-heading-row gap-3 mb-5">
              <div>
                <p className="section-kicker">Crop brief</p>
                <h2 className="text-headline-md font-semibold text-on-surface">作物簡介</h2>
              </div>
            </div>
            {infoLoading ? (
              <SkeletonCard />
            ) : cropInfo ? (
              <div className="space-y-3">
                {[
                  { icon: 'info', label: '特徵', value: cropInfo.feature },
                  { icon: 'calendar_month', label: '產季', value: cropInfo.season },
                  { icon: 'location_on', label: '主要產地', value: cropInfo.origin },
                ].map((row) => (
                  <div key={row.label} className="glass-card rounded-2xl px-4 py-3 flex items-start gap-3">
                    <span aria-hidden="true" className="material-symbols-outlined text-primary dark:text-primary-fixed mt-0.5" style={{ fontSize: '1.25rem' }}>{row.icon}</span>
                    <div>
                      <h3 className="text-label-bold text-on-surface-variant">{row.label}</h3>
                      <p className="text-body-md text-on-surface">{row.value}</p>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
          ) : null}

          {hasOriginWeather && cropInfo ? (
            <div className="section-shell">
              <div className="section-heading-row gap-3 mb-5">
                <div>
                  <p className="section-kicker">Origin weather</p>
                  <h2 className="text-headline-md font-semibold text-on-surface">
                    產地氣象 ({weather?.county || cropInfo.origin.split('、')[0]})
                  </h2>
                </div>
              </div>
              {weatherLoading ? (
                <div className="skeleton h-32 rounded-xl" />
              ) : weatherError ? (
                <div role="alert" aria-live="polite" className="flex flex-col items-center justify-center p-4 text-on-surface-variant gap-2">
                  <span className="material-symbols-outlined text-3xl" aria-hidden="true">cloud_off</span>
                  <p className="text-body-md">{/[一-鿿]/.test(weatherError) ? weatherError : '查無此產地的氣象資料'}</p>
                  <button
                    type="button"
                    onClick={() => setReloadKey((value) => value + 1)}
                    className="text-primary dark:text-primary-fixed text-label-bold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70 focus-visible:ring-offset-2 rounded"
                  >
                    重新載入氣象
                  </button>
                </div>
              ) : weather ? (
                <div>
                  <div className="grid grid-cols-3 gap-2 sm:gap-3">
                    {[
                      { icon: 'device_thermostat', label: '溫度', value: weather.temp !== null ? `${weather.temp}°C` : '--' },
                      // 豪雨時雨量可達四位數，四位數再帶小數會撐爆窄螢幕欄位，故 >=100mm 取整數
                      { icon: 'rainy', label: '日雨量', value: weather.rainfall !== null ? `${weather.rainfall >= 100 ? Math.round(weather.rainfall) : weather.rainfall}mm` : '--' },
                      { icon: 'humidity_percentage', label: '濕度', value: weather.humidity !== null ? `${weather.humidity}%` : '--' },
                    ].map((item) => (
                      <div key={item.label} className="market-pulse-chip market-pulse-chip--metric">
                        <span className="metric-chip-label">
                          <span aria-hidden="true" className="material-symbols-outlined">
                            {item.icon}
                          </span>
                          <span className="metric-chip-label__text">{item.label}</span>
                        </span>
                        <strong>{item.value}</strong>
                      </div>
                    ))}
                  </div>
                  <p className="text-label-sm text-on-surface-variant mt-2.5">來自產地即時觀測</p>
                </div>
              ) : (
                <div role="status" aria-live="polite" className="flex flex-col items-center justify-center p-4 text-on-surface-variant gap-2">
                  <span aria-hidden="true" className="material-symbols-outlined text-3xl">cloud_off</span>
                  <p className="text-body-md">查無產地氣象</p>
                </div>
              )}
            </div>
          ) : null}
        </section>
          )
        })()}

        {(showCostCard || showMarketCard) ? (
          <section className={`grid gap-4 ${showCostCard && showMarketCard ? 'lg:grid-cols-2' : ''}`}>
          {showCostCard ? (
          <div className="section-shell">
            <div className="section-heading-row gap-3 mb-5">
              <div>
                <p className="section-kicker">Cost spread</p>
                <h2 className="text-headline-md font-semibold text-on-surface">成本與行情對照</h2>
              </div>
            </div>
            {costLoading ? (
              <SkeletonCard />
            ) : costInsight && avgCost !== null ? (
              <div className="space-y-4">
                <div className="space-y-3">
                  <div>
                    <div className="flex items-center justify-between text-body-sm text-on-surface-variant mb-1">
                      <span>批發均價</span>
                      <span className="text-on-surface font-semibold">${formatPrice(latestPrice)}</span>
                    </div>
                    <div className="h-2 rounded-full bg-surface-container-high overflow-hidden">
                      <div className="h-full bg-primary" style={{ width: `${Math.max((latestPrice / compareMax) * 100, 8)}%` }} />
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between text-body-sm text-on-surface-variant mb-1">
                      <span>平均成本</span>
                      <span className="text-on-surface font-semibold">${formatPrice(avgCost)}</span>
                    </div>
                    <div className="h-2 rounded-full bg-surface-container-high overflow-hidden">
                      <div className="h-full bg-amber-500" style={{ width: `${Math.max((avgCost / compareMax) * 100, 8)}%` }} />
                    </div>
                  </div>
                </div>

                <div className="glass-card rounded-2xl px-4 py-3">
                  <p className="text-body-md text-on-surface">
                    差額：
                    <span className={`font-semibold ml-1 ${costGap !== null && costGap >= 0 ? 'text-primary dark:text-primary-fixed' : 'text-error'}`}>
                      {costGap === null ? '—' : `${costGap >= 0 ? '+' : ''}${costGap.toFixed(1)} 元/公斤`}
                    </span>
                  </p>
                  <p className="text-body-sm text-on-surface-variant mt-1">
                    成本樣本數：{costInsight.sampleSize} 筆，單位：{costInsight.unit}
                  </p>
                </div>
              </div>
            ) : costFiles.length > 0 ? (
              <div className="space-y-3">
                <p className="text-body-sm text-on-surface-variant">農糧署生產成本調查報告（PDF）</p>
                <ul className="space-y-2">
                  {costFiles.map((file, index) => (
                    <li key={index} className="glass-card rounded-2xl px-4 py-3 flex items-center justify-between gap-3">
                      <div>
                        <p className="text-body-sm font-semibold text-on-surface">{file.cropName}</p>
                        <p className="text-label-sm text-outline mt-0.5">{file.year} 年度{file.group ? ` ｜ ${file.group}` : ''}</p>
                      </div>
                      <a
                        href={file.pdfUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex-shrink-0 flex items-center gap-1 rounded-full bg-primary/10 px-3 py-1.5 text-label-sm text-primary dark:text-primary-fixed font-medium hover:bg-primary/20 transition-colors"
                      >
                        <span aria-hidden="true" className="material-symbols-outlined" style={{ fontSize: '0.9rem' }}>picture_as_pdf</span>
                        開啟
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
          ) : null}

          {showMarketCard ? (
          <div className="section-shell" aria-busy={marketsLoading}>
            <div className="section-heading-row gap-3 mb-5">
              <div>
                <p className="section-kicker">Market compare</p>
                <h2 className="text-headline-md font-semibold text-on-surface">各區市場比價</h2>
              </div>
            </div>
            {marketsLoading ? (
              <SkeletonCard />
            ) : marketsError ? (
              <div role="alert" aria-live="polite" className="flex flex-col items-center justify-center gap-2 p-4 text-center text-on-surface-variant">
                <span className="material-symbols-outlined text-3xl" aria-hidden="true">sync_problem</span>
                <p className="text-body-md">{marketsError}</p>
                <p className="text-body-sm">市場資料來源暫時沒有回應，稍後可以再試一次。</p>
                <button
                  type="button"
                  onClick={() => setReloadKey((value) => value + 1)}
                  className="text-primary dark:text-primary-fixed text-label-bold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70 focus-visible:ring-offset-2 rounded"
                >
                  重新載入比價
                </button>
              </div>
            ) : pricedMarkets.length === 0 ? (
              <div role="status" aria-live="polite" className="flex items-center justify-center p-4 text-body-sm text-on-surface-variant">
                目前沒有可用的跨市場比價資料。
              </div>
            ) : (
              <>
              <div className="grid grid-cols-2 gap-3 mb-4">
                {compareRegionOptions.length >= 2 ? (
                  <label className="flex flex-col gap-1 text-label-sm text-on-surface-variant">
                    地區
                    <span className="relative flex items-center">
                      <select
                        value={activeCompareRegion}
                        onChange={(e) => {
                          const next = e.target.value
                          setCompareRegion(isMarketRegion(next) ? next : '')
                          setCompareExpanded(false)
                        }}
                        className="appearance-none w-full pl-3 pr-8 py-2 rounded-xl text-label-bold bg-surface-container text-on-surface border border-outline-variant/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70"
                      >
                        <option value="">全部地區</option>
                        {compareRegionOptions.map((region) => <option key={region} value={region}>{region}</option>)}
                      </select>
                      <span aria-hidden="true" className="material-symbols-outlined pointer-events-none absolute right-2" style={{ fontSize: '18px' }}>expand_more</span>
                    </span>
                  </label>
                ) : null}
                <label className="flex flex-col gap-1 text-label-sm text-on-surface-variant">
                  排序
                  <span className="relative flex items-center">
                    <select
                      value={compareSort}
                      onChange={(e) => setCompareSort(e.target.value as CompareSort)}
                      className="appearance-none w-full pl-3 pr-8 py-2 rounded-xl text-label-bold bg-surface-container text-on-surface border border-outline-variant/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70"
                    >
                      {COMPARE_SORT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                    <span aria-hidden="true" className="material-symbols-outlined pointer-events-none absolute right-2" style={{ fontSize: '18px' }}>expand_more</span>
                  </span>
                </label>
              </div>
              {cheapestMarket && priciestMarket && comparedMarkets.length > 1 ? (
                <p className="text-body-sm text-on-surface-variant mb-3">
                  最便宜 <strong className="text-on-surface">{cheapestMarket.marketName} {formatPrice(cheapestMarket.avgPrice)}</strong>
                  {' · '}最貴 <strong className="text-on-surface">{priciestMarket.marketName} {formatPrice(priciestMarket.avgPrice)}</strong>
                  {' · '}價差 {formatPrice(priciestMarket.avgPrice - cheapestMarket.avgPrice)} {resolvedCategory === 'flower' ? '元' : priceUnit}
                </p>
              ) : null}
              <ul className="quote-list">
                {visibleComparedMarkets.map((m, index) => (
                  <li key={m.marketName}>
                    <Link
                      href={`/search?q=${encodeURIComponent(cropName)}&market=${encodeURIComponent(m.marketName)}&type=${searchType}`}
                      className="quote-link"
                    >
                      <QuoteRow name={cropName} title={m.marketName} category={resolvedCategory} subtitle={cropName} rank={index + 1}
                        price={m.avgPrice} change={m.priceChange} unit={resolvedCategory === 'flower' ? '元' : priceUnit} />
                    </Link>
                  </li>
                ))}
              </ul>
              {comparedMarkets.length > COMPARE_COLLAPSED_COUNT ? (
                <button
                  type="button"
                  onClick={() => setCompareExpanded((value) => !value)}
                  aria-expanded={compareExpanded}
                  className="mt-3 w-full min-h-11 inline-flex items-center justify-center gap-1 rounded-xl text-label-bold text-primary dark:text-primary-fixed hover:bg-surface-container focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-fixed/70"
                >
                  {compareExpanded ? '收合' : `顯示全部 ${comparedMarkets.length} 個市場`}
                  <span aria-hidden="true" className="material-symbols-outlined" style={{ fontSize: '18px' }}>{compareExpanded ? 'expand_less' : 'expand_more'}</span>
                </button>
              ) : null}
              </>
            )}
          </div>
          ) : null}
          </section>
        ) : null}

        {showTraceabilityCard ? (
          <section className="section-shell">
          <div className="section-heading-row gap-3 mb-5">
            <div>
              <p className="section-kicker">Traceability</p>
              <h2 className="text-headline-md font-semibold text-on-surface">產地追溯摘要</h2>
            </div>
          </div>
          {traceabilityLoading ? (
            <SkeletonCard />
          ) : (
            <ul className="grid gap-3 lg:grid-cols-2">
              {traceability.map((item, index) => (
                <li key={`${item.traceCode}-${index}`} className="glass-card rounded-2xl px-4 py-3">
                  <p className="text-body-md font-semibold text-on-surface">{item.productName}</p>
                  <p className="text-body-sm text-on-surface-variant mt-0.5">
                    {item.producerName && item.producerName !== '未揭露' && `生產者：${item.producerName} ｜ `}
                    產地：{item.county}
                    {item.mark && <span className="ml-1 text-primary dark:text-primary-fixed font-medium">｜ {item.mark}</span>}
                  </p>
                  <p className="text-label-sm text-outline mt-1">溯源編號：{item.traceCode} ｜ 來源：{item.sourceSystem}</p>
                </li>
              ))}
            </ul>
          )}
          </section>
        ) : null}
      </div>
    </div>
  )
}
