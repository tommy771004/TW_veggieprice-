'use client'

import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import { m, AnimatePresence } from 'framer-motion'
import { SkeletonList } from '@/components/ui/SkeletonCard'
import { ProduceRow } from '@/components/ui/ProduceRow'
import { CropIcon } from '@/components/ui/CropIcon'
import { AffiliateMarquee } from '@/components/affiliate/AffiliateMarquee'
import { formatPrice, debounce, subtractDays, todayISO } from '@/lib/utils'
import type {
  ProducePrice,
  SearchFilters,
  MarketTypeOption,
  MarketRestDay,
  MarketWeatherRiskSummary,
} from '@/lib/types'
import {
  fetchMarketOptions,
  fetchMarketRestDays,
  fetchMarketWeatherRisk,
} from '@/lib/api'
import { fromCompactPricePayload, isCompactPricePayload } from '@/lib/priceDto'
import {
  DEFAULT_SEARCH_PAGE_SIZE,
  SEARCH_PAGE_SIZES,
  getUserPreferences,
  isSearchPageSize,
  updateUserPreferences,
  type SearchPageSize,
} from '@/lib/preferences'
import { DEFAULT_MARKET, ALL_MARKET_SENTINEL } from '@/lib/constants'
import { usePublishAssistantView } from '@/lib/client/assistantView'
import { ASSISTANT_MARKET_TYPES, type AssistantMarketType } from '@/lib/assistantCore'
import {
  groupMarketsByRegion,
  hasMultipleRegions,
  isMarketRegion,
  parseRegionValue,
  toRegionValue,
} from '@/lib/marketRegion'

const searchStaggerContainer = {
  hidden: {},
  show: { transition: { staggerChildren: 0.045, delayChildren: 0.02 } },
}

const searchItemVariant = {
  hidden: { opacity: 0, y: 12 },
  show: {
    opacity: 1,
    y: 0,
    transition: { type: 'spring', stiffness: 350, damping: 26 },
  },
}

type RangeParams =
  | { kind: 'single'; date: string }
  | { kind: 'range'; startDate: string; endDate: string }

const DATE_RANGES: ReadonlyArray<{ label: string; value: SearchFilters['dateRange'] }> = [
  { label: '今日', value: '1d' },
  { label: '近一週', value: '1w' },
  { label: '近一月', value: '1m' },
]

const SORT_OPTIONS: ReadonlyArray<{ label: string; value: SearchFilters['sortBy'] }> = [
  { label: '預設', value: 'name' },
  { label: '價格 ↑', value: 'price_asc' },
  { label: '價格 ↓', value: 'price_desc' },
  { label: '漲跌幅', value: 'change' },
]

const FALLBACK_MARKET_TYPES: ReadonlyArray<MarketTypeOption> = [
  { value: 'Veg', label: '蔬菜市場', description: '蔬菜批發市場即時行情' },
  { value: 'Fruit', label: '水果市場', description: '水果批發市場即時行情' },
  { value: 'Flower', label: '花卉市場', description: '花卉批發市場交易行情' },
  { value: 'meat', label: '肉品家禽', description: '畜產品交易行情' },
  { value: 'seafood', label: '漁產市場', description: '漁產品交易行情' },
]

const FALLBACK_MARKETS = [ALL_MARKET_SENTINEL]

/** Feeds whose 全部市場 / region view collapses into one 均價 row per crop. */
const CROP_AVERAGE_TYPES: ReadonlyArray<MarketTypeOption['value']> = ['Veg', 'Fruit', 'Flower']

/** True when `value` (a market name or `region:…`) is selectable within `list`. */
function isMarketValueAvailable(value: string, list: string[]): boolean {
  if (list.includes(value)) return true
  const region = parseRegionValue(value)
  if (!region) return false
  return groupMarketsByRegion(list).some((group) => group.region === region)
}

function getRangeDates(range: SearchFilters['dateRange']): RangeParams {
  const endDate = todayISO()

  if (range === '1w') {
    return { kind: 'range', startDate: subtractDays(endDate, 6), endDate }
  }

  if (range === '1m') {
    return { kind: 'range', startDate: subtractDays(endDate, 29), endDate }
  }

  return { kind: 'single', date: endDate }
}

// 花卉批發資料以「台北市場」為主要且最完整的來源，故花卉類預設帶此市場，
// 避免落在空的「全部市場」聚合而查無資料。
const FLOWER_DEFAULT_MARKET = '台北市場'

function pickDefaultMarketForType(
  type: MarketTypeOption['value'],
  list: string[],
  preferredMarket?: string,
): string {
  if (type === 'Flower' && list.includes(FLOWER_DEFAULT_MARKET)) {
    return FLOWER_DEFAULT_MARKET
  }
  if (preferredMarket && list.includes(preferredMarket)) {
    return preferredMarket
  }
  if (list.includes(DEFAULT_MARKET)) {
    return DEFAULT_MARKET
  }
  return list.find((name) => name !== ALL_MARKET_SENTINEL) ?? list[0] ?? DEFAULT_MARKET
}

export function SearchContent() {
  const searchParams = useSearchParams()
  const initialQuery = searchParams?.get('q') || ''

  const [query, setQuery] = useState(initialQuery)
  const [results, setResults] = useState<ProducePrice[]>([])
  const [loading, setLoading] = useState(false)
  // Keep the first render identical on the server and client. Preferences are
  // applied by the metadata effect below after hydration; URL deep links are
  // safe to use immediately because they are available in both environments.
  const [market, setMarket] = useState(() =>
    searchParams?.get('market') || DEFAULT_MARKET,
  )
  const [marketType, setMarketType] = useState<MarketTypeOption['value']>(() => {
    const requestedType = searchParams?.get('type')
    return FALLBACK_MARKET_TYPES.some((option) => option.value === requestedType)
      ? (requestedType as MarketTypeOption['value'])
      : 'Veg'
  })
  const [marketTypeOptions, setMarketTypeOptions] = useState<MarketTypeOption[]>([...FALLBACK_MARKET_TYPES])
  const [marketsByType, setMarketsByType] = useState<Record<string, string[]>>({})
  const [marketsList, setMarketsList] = useState<string[]>(FALLBACK_MARKETS)
  const [dateRange, setDateRange] = useState<SearchFilters['dateRange']>('1d')
  const [sortBy, setSortBy] = useState<SearchFilters['sortBy']>('name')
  const [autocomplete, setAutocomplete] = useState<string[]>([])
  const [acIndex, setAcIndex] = useState(-1)
  const [showPriceFilter, setShowPriceFilter] = useState(false)
  const [minPrice, setMinPrice] = useState('')
  const [maxPrice, setMaxPrice] = useState('')
  const [error, setError] = useState('')
  const [currentPage, setCurrentPage] = useState(1)
  const [nextRestDay, setNextRestDay] = useState<MarketRestDay | null>(null)
  const [weatherRisk, setWeatherRisk] = useState<MarketWeatherRiskSummary | null>(null)
  const [isHydrating, setIsHydrating] = useState(false)
  const [hasMoreServerData, setHasMoreServerData] = useState(false)
  const [hydrationParams, setHydrationParams] = useState<string>('')
  const [pageSize, setPageSize] = useState<SearchPageSize>(DEFAULT_SEARCH_PAGE_SIZE)
  
  const lastSearchId = useRef(0)

  // Lets the price assistant answer about the crop and market being searched.
  usePublishAssistantView({
    page: 'search',
    query: query.trim() || undefined,
    market,
    marketType: (ASSISTANT_MARKET_TYPES as readonly string[]).includes(marketType)
      ? (marketType as AssistantMarketType)
      : undefined,
  })

  // Apply URL query (q / type / market) when landing from home movers etc.
  useEffect(() => {
    const urlQ = searchParams?.get('q')
    if (urlQ != null && urlQ !== query) {
      setQuery(urlQ)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])

  useEffect(() => {
    let cancelled = false

    const prefs = getUserPreferences()
    const urlMarket = searchParams?.get('market')
    const urlType = searchParams?.get('type')
    const preferredMarket = prefs.preferredMarket
    const preferredMarketType = prefs.preferredMarketType
    setPageSize(prefs.searchPageSize)

    fetchMarketOptions().then((meta) => {
      if (cancelled) return

      // Ensure meat/seafood tabs exist even if meta is partial
      const types = [...meta.marketTypes]
      for (const fb of FALLBACK_MARKET_TYPES) {
        if (!types.some((t) => t.value === fb.value)) types.push(fb)
      }
      setMarketTypeOptions(types)
      const byType: Record<string, string[]> = { ...meta.marketsByType }
      if (!byType.meat?.length) byType.meat = ['全國平均', '全部市場']
      if (!byType.seafood?.length) byType.seafood = ['全部市場']
      if (!byType.Flower?.length)
        byType.Flower = ['全部市場', '台北市場', '台中市場', '彰化市場', '台南市場', '高雄市場']
      setMarketsByType(byType)

      // Determine starting market
      const initialMarket = urlMarket || preferredMarket || DEFAULT_MARKET

      // Find which marketType contains initialMarket, prioritizing urlType or preferredMarketType if set
      let resolvedType: MarketTypeOption['value'] | null = null
      if (urlType && (byType[urlType]?.length || types.some((t) => t.value === urlType))) {
        resolvedType = urlType as MarketTypeOption['value']
      } else if (preferredMarketType && byType[preferredMarketType]?.includes(initialMarket)) {
        resolvedType = preferredMarketType
      } else {
        for (const [mType, list] of Object.entries(byType)) {
          if (list.includes(initialMarket)) {
            resolvedType = mType as MarketTypeOption['value']
            break
          }
        }
      }

      if (!resolvedType) {
        resolvedType = (preferredMarketType && types.some((option) => option.value === preferredMarketType))
          ? preferredMarketType
          : meta.defaultMarketType
      }

      setMarketType(resolvedType)

      const list = byType[resolvedType] ?? FALLBACK_MARKETS
      setMarketsList(list)

      if (resolvedType === 'Flower' && !list.includes(initialMarket)) {
        // Flower has no meaningful default outside 台北市場; land there unless the
        // deep link explicitly asked for another (valid) flower market.
        setMarket(pickDefaultMarketForType('Flower', list, preferredMarket))
      } else if (isMarketValueAvailable(initialMarket, list)) {
        setMarket(initialMarket)
      } else if (urlMarket && list.length) {
        // URL asked for a market not in this type (e.g. 全部市場 on meat) — prefer list default
        const fallback =
          list.includes('全部市場')
            ? '全部市場'
            : list.includes('全國平均')
              ? '全國平均'
              : list.includes(meta.defaultMarket)
                ? meta.defaultMarket
                : (list.find((name) => name !== '全部市場') ?? list[0] ?? DEFAULT_MARKET)
        setMarket(fallback)
      } else {
        const fallback = list.includes(meta.defaultMarket) ? meta.defaultMarket : (list.find((name) => name !== '全部市場') ?? list[0] ?? DEFAULT_MARKET)
        setMarket(fallback)
      }
    }).catch(console.error)

    return () => {
      cancelled = true
    }
    // Re-run when type/market deep-link params change (e.g. from home movers)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])


  // A whole-region selection has no single market calendar or weather station.
  const contextMarket = parseRegionValue(market) ? ALL_MARKET_SENTINEL : market

  useEffect(() => {
    let cancelled = false
    const today = todayISO()
    const endDate = subtractDays(today, -45)

    Promise.allSettled([
      fetchMarketRestDays({ market: contextMarket, startDate: today, endDate }),
      fetchMarketWeatherRisk(contextMarket),
    ]).then(([restResult, weatherResult]) => {
      if (cancelled) return
      if (restResult.status === 'fulfilled') {
        const next = restResult.value
          .filter((item) => item.date >= today)
          .sort((a, b) => a.date.localeCompare(b.date))[0] ?? null
        setNextRestDay(next)
      } else {
        setNextRestDay(null)
      }

      if (weatherResult.status === 'fulfilled') {
        setWeatherRisk(weatherResult.value)
      } else {
        setWeatherRisk(null)
      }
    })
    return () => { cancelled = true }
  }, [contextMarket])

  const doSearch = useMemo(
    () => debounce(async (
      q: string,
      mkt: string,
      mktType: MarketTypeOption['value'],
      range: SearchFilters['dateRange'],
      limit: SearchPageSize,
    ) => {
      setLoading(true)
      setError('')
      const searchId = ++lastSearchId.current
      try {
        const params = new URLSearchParams()
        if (q) params.set('crop', q)
        const region = parseRegionValue(mkt)
        if (region) params.set('region', region)
        else if (mkt !== ALL_MARKET_SENTINEL) params.set('market', mkt)
        if (mktType) params.set('type', mktType)
        // 全部市場／整個區域: one 均價 row per crop instead of one row per market.
        if ((region || mkt === ALL_MARKET_SENTINEL) && CROP_AVERAGE_TYPES.includes(mktType)) {
          params.set('group', 'crop')
        }
        const dateParams = getRangeDates(range)
        if (dateParams.kind === 'single') {
          params.set('date', dateParams.date)
        } else {
          params.set('startDate', dateParams.startDate)
          params.set('endDate', dateParams.endDate)
        }

        const page1Params = new URLSearchParams(params)
        page1Params.set('page', '1')
        page1Params.set('limit', String(limit))
        page1Params.set('format', 'array')

        const res = await fetch(`/api/prices?${page1Params}`)
        const json = await res.json()

        if (!res.ok) {
          throw new Error(json.error || '暫時無法取得搜尋結果')
        }

        if (searchId !== lastSearchId.current) return
        
        // Positional rows are decoded through the shared contract helper, so the
        // fields the server encodes (priceChange included) always land here.
        const data: ProducePrice[] = isCompactPricePayload(json)
          ? fromCompactPricePayload(json)
          : ((json.data || json) as ProducePrice[])
        
        setResults(data)
        if (q.length >= 1) {
          setAutocomplete([...new Set(data.map((d) => d.cropName).filter((n) => n.includes(q)))].slice(0, 5))
        } else {
          setAutocomplete([])
        }
        setLoading(false)

        if (json.hasNextPage) {
          setHasMoreServerData(true)
          setHydrationParams(params.toString())
        } else {
          setHasMoreServerData(false)
        }
      } catch (err) {
        if (searchId === lastSearchId.current) {
          setResults([])
          setAutocomplete([])
          setError(err instanceof Error ? err.message : '暫時無法取得搜尋結果')
          setLoading(false)
        }
      }
    }, 350),
    []
  )

  const loadRemainingData = async () => {
    if (!hydrationParams) return
    setIsHydrating(true)
    try {
      const searchId = lastSearchId.current
      const r = await fetch(`/api/prices?${hydrationParams}&format=array`)
      if (!r.ok) return
      const json = await r.json()
      
      let fullData: ProducePrice[] | null
      if (isCompactPricePayload(json)) {
        fullData = fromCompactPricePayload(json)
      } else {
        fullData = Array.isArray(json) ? json : (Array.isArray(json.data) ? json.data : null)
      }
      
      if (searchId === lastSearchId.current && fullData !== null) {
        setResults(fullData)
        setHasMoreServerData(false)
      }
    } catch(err) {
      console.error(err)
    } finally {
      setIsHydrating(false)
    }
  }

  useEffect(() => { doSearch(query, market, marketType, dateRange, pageSize) }, [query, market, marketType, dateRange, pageSize, doSearch])

  // The first page paints fast; then pull the rest so the count, pager and the
  // chosen page size reflect every match instead of only the first request.
  useEffect(() => {
    if (hasMoreServerData && hydrationParams) void loadRemainingData()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasMoreServerData, hydrationParams])

  // Reset to page 1 whenever results or sort/filter options change
  useEffect(() => { setCurrentPage(1) }, [results, minPrice, maxPrice, sortBy, pageSize])

  const priceFiltered = useMemo(() => results.filter((item) => {
    const min = parseFloat(minPrice)
    const max = parseFloat(maxPrice)
    if (!isNaN(min) && item.avgPrice < min) return false
    if (!isNaN(max) && item.avgPrice > max) return false
    return true
  }), [results, minPrice, maxPrice])

  const sorted = useMemo(() => priceFiltered.toSorted((a, b) => {
    if (sortBy === 'price_asc') return a.avgPrice - b.avgPrice
    if (sortBy === 'price_desc') return b.avgPrice - a.avgPrice
    if (sortBy === 'change') return (b.priceChange ?? 0) - (a.priceChange ?? 0)
    return a.cropName.localeCompare(b.cropName, 'zh-TW')
  }), [priceFiltered, sortBy])

  const hasPriceFilter = minPrice !== '' || maxPrice !== ''
  const pageCount = Math.ceil(sorted.length / pageSize)
  const paginated = sorted.slice((currentPage - 1) * pageSize, currentPage * pageSize)
  const marketGroups = groupMarketsByRegion(marketsList, [ALL_MARKET_SENTINEL])
  // Only the 蔬果／花卉 feeds can filter by region server-side.
  const showRegionGroups = CROP_AVERAGE_TYPES.includes(marketType) && hasMultipleRegions(marketGroups)
  const regionOptions = marketGroups.flatMap((group) => (isMarketRegion(group.region) ? [group.region] : []))
  const handlePageSizeChange = (value: string) => {
    const next = Number(value)
    if (!isSearchPageSize(next)) return
    setPageSize(next)
    updateUserPreferences({ searchPageSize: next })
  }
  const activeDateLabel = DATE_RANGES.find((item) => item.value === dateRange)?.label ?? '今日'
  const activeMarketTypeLabel = marketTypeOptions.find((item) => item.value === marketType)?.label ?? '蔬菜市場'


  return (
    <div className="search-page-shell px-section-margin py-section-gap space-y-section-gap">

      <section className="section-shell space-y-4">
        <div className="section-heading-row gap-3">
          <div>
            <h1 className="text-headline-lg font-black text-on-surface">作物行情搜尋台</h1>
          </div>
        </div>

        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_18rem]">
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none">
              <span className="material-symbols-outlined text-outline" style={{ fontSize: '1.375rem' }}>search</span>
            </div>
            <input
              suppressHydrationWarning
              type="search"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setAutocomplete([]); setAcIndex(-1) }}
              onKeyDown={(e) => {
                if (autocomplete.length === 0) return
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setAcIndex((i) => (i + 1) % autocomplete.length)
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setAcIndex((i) => (i <= 0 ? autocomplete.length - 1 : i - 1))
                } else if (e.key === 'Enter' && acIndex >= 0) {
                  e.preventDefault()
                  setQuery(autocomplete[acIndex]); setAutocomplete([]); setAcIndex(-1)
                } else if (e.key === 'Escape') {
                  setAutocomplete([]); setAcIndex(-1)
                }
              }}
              placeholder="搜尋作物名稱… (支援注音輸入)"
              aria-label="搜尋作物"
              role="combobox"
              aria-expanded={autocomplete.length > 0}
              aria-controls="search-autocomplete"
              aria-autocomplete="list"
              aria-activedescendant={acIndex >= 0 ? `search-ac-${acIndex}` : undefined}
              autoComplete="off"
              className="w-full bg-white/80 dark:bg-zinc-800/85 dark:text-zinc-100 dark:border-zinc-700/80 border border-white/40 shadow-sm rounded-full py-3 pl-12 pr-12 text-body-md text-on-surface focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-transparent transition-[background-color,box-shadow] backdrop-blur-md"
            />
            <button
              onClick={() => setShowPriceFilter(!showPriceFilter)}
              className={`absolute inset-y-0 right-0 pr-4 flex items-center transition-colors ${
                hasPriceFilter ? 'text-primary' : 'text-primary-container'
              }`}
              title="價格區間篩選"
              aria-label="價格區間篩選"
              aria-expanded={showPriceFilter}
            >
              <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: '1.375rem' }}>
                {hasPriceFilter ? 'filter_alt' : 'tune'}
              </span>
            </button>

            {autocomplete.length > 0 && (
              <div
                id="search-autocomplete"
                role="listbox"
                aria-label="搜尋建議"
                className="absolute top-full mt-2 w-full glass-card-solid rounded-2xl overflow-hidden z-10 shadow-glass"
              >
                {autocomplete.map((name, i) => (
                  <button
                    key={name}
                    id={`search-ac-${i}`}
                    role="option"
                    aria-selected={i === acIndex}
                    onMouseEnter={() => setAcIndex(i)}
                    onClick={() => { setQuery(name); setAutocomplete([]); setAcIndex(-1) }}
                    className={`w-full text-left px-4 py-3 text-body-md text-on-surface transition-colors flex items-center gap-3 ${
                      i === acIndex ? 'bg-surface-container' : 'hover:bg-surface-container'
                    }`}
                  >
                    <CropIcon name={name} className="w-6 h-6 shrink-0" />
                    {name}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Price Range Panel */}
      {showPriceFilter && (
        <div className="glass-card rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-label-bold font-semibold text-on-surface flex items-center gap-2">
              <span className="material-symbols-outlined text-primary" style={{ fontSize: '1.125rem' }}>price_change</span>
              價格區間篩選 (元/公斤)
            </h2>
            {hasPriceFilter && (
              <button
                onClick={() => { setMinPrice(''); setMaxPrice('') }}
                className="text-label-bold text-outline hover:text-on-surface transition-colors"
              >
                清除
              </button>
            )}
          </div>
          <div className="flex items-center gap-3">
            <div className="flex-1">
              <label htmlFor="min-price" className="text-body-sm text-on-surface-variant mb-1 block">最低價格</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-outline text-body-sm">$</span>
                <input
                  suppressHydrationWarning
                  id="min-price"
                  type="number"
                  value={minPrice}
                  onChange={(e) => setMinPrice(e.target.value)}
                  placeholder="0"
                  min="0"
                  className="w-full bg-white/60 dark:bg-zinc-800/80 dark:text-zinc-100 dark:border-zinc-700/80 border border-outline-variant/40 rounded-xl py-2 pl-7 pr-3 text-body-md text-on-surface focus:outline-none focus:ring-2 focus:ring-primary/30 transition-[background-color,box-shadow]"
                />
              </div>
            </div>
            <span className="text-outline mt-5">—</span>
            <div className="flex-1">
              <label htmlFor="max-price" className="text-body-sm text-on-surface-variant mb-1 block">最高價格</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-outline text-body-sm">$</span>
                <input
                  suppressHydrationWarning
                  id="max-price"
                  type="number"
                  value={maxPrice}
                  onChange={(e) => setMaxPrice(e.target.value)}
                  placeholder="999"
                  min="0"
                  className="w-full bg-white/60 dark:bg-zinc-800/80 dark:text-zinc-100 dark:border-zinc-700/80 border border-outline-variant/40 rounded-xl py-2 pl-7 pr-3 text-body-md text-on-surface focus:outline-none focus:ring-2 focus:ring-primary/30 transition-[background-color,box-shadow]"
                />
              </div>
            </div>
          </div>
          <div className="flex gap-2 flex-wrap">
            {[
              { label: '20 元以下', min: '', max: '20' },
              { label: '20–50 元', min: '20', max: '50' },
              { label: '50–100 元', min: '50', max: '100' },
              { label: '100 元以上', min: '100', max: '' },
            ].map((preset) => (
              <m.button
                key={preset.label}
                whileHover={{ y: -1 }}
                whileTap={{ scale: 0.95 }}
                transition={{ type: 'spring', stiffness: 400, damping: 25 }}
                onClick={() => { setMinPrice(preset.min); setMaxPrice(preset.max) }}
                className={`text-label-bold px-3 py-1.5 rounded-full border transition-colors ${
                  minPrice === preset.min && maxPrice === preset.max
                    ? 'bg-primary text-on-primary border-primary shadow-sm ring-1 ring-primary'
                    : 'bg-white/50 dark:bg-zinc-800/50 dark:text-zinc-300 dark:border-zinc-700/60 border-outline-variant/30 text-on-surface-variant hover:bg-white/70 dark:hover:bg-zinc-700/80'
                }`}
              >
                {preset.label}
              </m.button>
            ))}
          </div>
        </div>
      )}

      {/* Market type chips */}
      <div className="section-shell flex !overflow-x-auto no-scrollbar pb-2">
        <div className="flex gap-2 w-max items-center">
          {marketTypeOptions.map((opt) => (
            <m.button
              key={opt.value}
              whileHover={{ y: -1 }}
              whileTap={{ scale: 0.95 }}
              transition={{ type: 'spring', stiffness: 400, damping: 25 }}
              onClick={() => {
                const nextType = opt.value as MarketTypeOption['value']
                const typeChanged = nextType !== marketType
                setMarketType(nextType)
                const metaMarkets = marketsByType[nextType]
                if (metaMarkets) {
                  setMarketsList(metaMarkets)
                  // On a real type switch, pick a sensible default market. Flower
                  // always resets to 台北市場 (its only reliably-populated market);
                  // other types keep the current market when it's still valid.
                  const needsNewMarket =
                    typeChanged && (!isMarketValueAvailable(market, metaMarkets) || nextType === 'Flower')
                  if (needsNewMarket) {
                    const prefs = typeof window !== 'undefined' ? getUserPreferences() : null
                    setMarket(pickDefaultMarketForType(nextType, metaMarkets, prefs?.preferredMarket))
                  }
                }
              }}
              className={`px-5 py-2.5 rounded-full text-label-bold whitespace-nowrap flex items-center gap-2 transition-colors touch-target ${
                marketType === opt.value
                  ? 'bg-primary text-white shadow-md'
                  : 'glass-chip text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {opt.label === '蔬菜市場' ? '🥬 蔬菜類' : opt.label === '水果市場' ? '🍎 水果類' : opt.label === '花卉市場' ? '🌸 花卉類' : opt.label === '肉品家禽' ? '🐖 肉品家禽' : '🐟 漁產市場'}
            </m.button>
          ))}
        </div>
      </div>

      {/* Results Count + inline market / date / sort controls */}
      <div className="result-meta-bar flex-wrap gap-x-3 gap-y-3">
        <div className="flex items-center justify-between gap-3 w-full md:w-auto">
          <p className="text-body-sm text-on-surface-variant shrink-0">
            {loading ? '搜尋中…' : error ? '目前無法載入搜尋結果' : `共 ${sorted.length} 筆結果${pageCount > 1 ? `，第 ${currentPage}/${pageCount} 頁` : ''}`}
            {hasPriceFilter && !loading && (
              <span className="ml-2 text-primary font-medium">
                (${minPrice || '0'} – ${maxPrice || '∞'} 元)
              </span>
            )}
          </p>
          <label className="flex items-center gap-1.5 text-body-sm text-on-surface-variant shrink-0">
            每頁
            <span className="flex items-center glass-chip rounded-full px-3 py-1 text-label-bold text-sm">
              <select
                suppressHydrationWarning
                aria-label="每頁顯示筆數"
                value={pageSize}
                onChange={(e) => handlePageSizeChange(e.target.value)}
                className="bg-transparent text-primary-container font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer"
              >
                {SEARCH_PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
              </select>
            </span>
            筆
          </label>
        </div>

        <div className="flex items-center gap-2 w-full md:w-auto min-w-0 overflow-x-auto no-scrollbar -my-1 py-1">
          <div className="flex items-center gap-1 glass-chip rounded-full px-3 py-1.5 text-label-bold text-sm whitespace-nowrap shrink-0">
            <span className="material-symbols-outlined text-outline" aria-hidden="true" style={{ fontSize: '1rem' }}>store</span>
            <select
              suppressHydrationWarning
              aria-label="選擇市場"
              value={market}
              onChange={(e) => setMarket(e.target.value)}
              className="bg-transparent text-primary-container font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer"
            >
              {showRegionGroups ? (
                <>
                  {marketsList.includes(ALL_MARKET_SENTINEL) && (
                    <option value={ALL_MARKET_SENTINEL}>{ALL_MARKET_SENTINEL}</option>
                  )}
                  <optgroup label="整個區域">
                    {regionOptions.map((region) => (
                      <option key={region} value={toRegionValue(region)}>{region}全區</option>
                    ))}
                  </optgroup>
                  {marketGroups.map((group) => (
                    <optgroup key={group.region} label={group.region}>
                      {group.markets.map((name) => <option key={name} value={name}>{name}</option>)}
                    </optgroup>
                  ))}
                </>
              ) : (
                marketsList.map((m) => <option key={m}>{m}</option>)
              )}
            </select>
          </div>

          <div className="w-[1px] h-5 bg-outline-variant/50 shrink-0"></div>

          {DATE_RANGES.map((d) => (
            <button
              key={d.value}
              onClick={() => setDateRange(d.value)}
              className={`flex items-center gap-1 px-3 py-1.5 rounded-full text-label-bold text-sm whitespace-nowrap backdrop-blur-sm border transition-colors shrink-0 ${
                dateRange === d.value
                  ? 'bg-primary-container/10 border-primary-container/20 text-primary-container'
                  : 'bg-white/50 dark:bg-zinc-800/60 dark:border-zinc-700/60 border-outline-variant/30 text-on-surface-variant hover:bg-white/60'
              }`}
            >
              {d.label}
            </button>
          ))}

          <div className="w-[1px] h-5 bg-outline-variant/50 shrink-0"></div>

          <div className="flex items-center gap-1 glass-chip rounded-full px-3 py-1.5 text-label-bold text-sm whitespace-nowrap shrink-0">
            <span className="material-symbols-outlined text-outline" aria-hidden="true" style={{ fontSize: '1rem' }}>sort</span>
            <select
              suppressHydrationWarning
              aria-label="排序方式"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SearchFilters['sortBy'])}
              className="bg-transparent text-primary-container font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer"
            >
              {SORT_OPTIONS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </div>

          {query && !loading && (
            <button
              onClick={() => { setQuery(''); setAutocomplete([]) }}
              className="text-label-bold text-outline hover:text-on-surface transition-colors flex items-center gap-1 shrink-0 ml-1"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '1rem' }}>close</span>
              清除
            </button>
          )}
        </div>
      </div>

      {/* Results List */}
      {loading ? (
        <SkeletonList count={6} className="quote-list" />
      ) : (
        <m.div
          key={`${currentPage}-${market}-${marketType}-${query}`}
          variants={searchStaggerContainer}
          initial={false}
          animate="show"
          className="quote-list"
        >
          {error && (
            <div className="glass-card-solid rounded-2xl px-4 py-5 text-center text-on-surface-variant md:col-span-2">
              <div className="text-4xl mb-2">🧺</div>
              <p className="text-body-lg font-semibold text-on-surface">系統維護中或資料暫時無法取得</p>
              <p className="text-body-sm mt-1">{error}</p>
              <m.button
                whileHover={{ scale: 1.03 }}
                whileTap={{ scale: 0.97 }}
                transition={{ type: 'spring', stiffness: 400, damping: 25 }}
                onClick={() => doSearch(query, market, marketType, dateRange, pageSize)}
                className="mt-4 text-primary text-label-bold hover:underline"
              >
                重新載入
              </m.button>
            </div>
          )}

          {paginated.map((item, index) => (
            <m.div
              key={`${item.cropCode}-${item.marketName}-${item.date}-${index}`}
              variants={searchItemVariant}
              layout
            >
              <ProduceRow item={item} category={marketType === 'Fruit' ? 'fruit' : marketType === 'Flower' ? 'flower' : marketType === 'meat' ? 'meat' : marketType === 'seafood' ? 'seafood' : 'vegetable'} showDetails={true} />
            </m.div>
          ))}

          {/* Pagination */}
          {pageCount > 1 && (
            <div className="flex items-center justify-center gap-2 pt-2 pb-1 md:col-span-2">
              <m.button
                whileHover={currentPage === 1 ? {} : { scale: 1.02 }}
                whileTap={currentPage === 1 ? {} : { scale: 0.98 }}
                transition={{ type: 'spring', stiffness: 400, damping: 25 }}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                disabled={currentPage === 1}
                className="flex items-center gap-1 px-4 py-2 rounded-full text-label-bold border transition-[background-color,opacity] disabled:opacity-30 disabled:cursor-not-allowed bg-white/50 border-outline-variant/30 text-on-surface-variant hover:bg-white/70"
              >
                <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: '1.125rem' }}>chevron_left</span>
                上一頁
              </m.button>
              <div className="flex gap-1">
                {Array.from({ length: pageCount }, (_, i) => i + 1)
                  .filter((p) => p === 1 || p === pageCount || Math.abs(p - currentPage) <= 1)
                  .reduce<(number | 'ellipsis')[]>((acc, p, idx, arr) => {
                    if (idx > 0 && p - (arr[idx - 1] as number) > 1) acc.push('ellipsis')
                    acc.push(p)
                    return acc
                  }, [])
                  .map((p, idx) =>
                    p === 'ellipsis' ? (
                      <span key={`e-${idx}`} className="px-2 py-2 text-on-surface-variant">…</span>
                    ) : (
                      <m.button
                        key={p}
                        whileHover={{ scale: 1.05 }}
                        whileTap={{ scale: 0.95 }}
                        transition={{ type: 'spring', stiffness: 400, damping: 25 }}
                        onClick={() => setCurrentPage(p as number)}
                        className={`w-9 h-9 rounded-full text-label-bold border transition-[background-color,color,border-color] ${
                          currentPage === p
                             ? 'bg-primary-container/10 border-primary-container/30 text-primary-container'
                             : 'bg-white/50 border-outline-variant/30 text-on-surface-variant hover:bg-white/70'
                        }`}
                      >
                        {p}
                      </m.button>
                    )
                  )}
              </div>
              <m.button
                whileHover={currentPage === pageCount ? {} : { scale: 1.02 }}
                whileTap={currentPage === pageCount ? {} : { scale: 0.98 }}
                transition={{ type: 'spring', stiffness: 400, damping: 25 }}
                onClick={() => setCurrentPage((p) => Math.min(pageCount, p + 1))}
                disabled={currentPage === pageCount}
                className="flex items-center gap-1 px-4 py-2 rounded-full text-label-bold border transition-[background-color,opacity] disabled:opacity-30 disabled:cursor-not-allowed bg-white/50 border-outline-variant/30 text-on-surface-variant hover:bg-white/70"
              >
                下一頁
                <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: '1.125rem' }}>chevron_right</span>
              </m.button>
            </div>
          )}

          {hasMoreServerData && (
            <div className="flex justify-center pt-4 pb-2 md:col-span-2">
              <m.button
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.98 }}
                transition={{ type: 'spring', stiffness: 400, damping: 25 }}
                onClick={loadRemainingData}
                disabled={isHydrating}
                className="flex items-center gap-2 px-6 py-2.5 rounded-full text-label-bold bg-primary/10 text-primary hover:bg-primary/20 transition-colors disabled:opacity-50"
              >
                {isHydrating ? (
                  <>
                    <span className="w-4 h-4 border-2 border-primary/30 border-t-primary rounded-full animate-spin block"></span>
                    正在載入全部資料…
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined" style={{ fontSize: '1.25rem' }}>download</span>
                    載入其餘相符資料
                  </>
                )}
              </m.button>
            </div>
          )}

          {sorted.length === 0 && !loading && !error && (
            <div role="status" className="text-center py-16 text-on-surface-variant md:col-span-2">
              <span className="material-symbols-outlined text-5xl block mb-3">search_off</span>
              {results.length > 0 && hasPriceFilter ? (
                <>
                  <p className="text-body-lg">此價格區間無資料</p>
                  <p className="text-body-sm mt-1">保留關鍵字與市場，只移除價格限制即可查看結果。</p>
                </>
              ) : query ? (
                <>
                  <p className="text-body-lg">找不到「{query}」的相關結果</p>
                  <p className="text-body-sm mt-1">請嘗試其他關鍵字，或清除篩選條件</p>
                </>
              ) : hasPriceFilter ? (
                <>
                  <p className="text-body-lg">此價格區間無資料</p>
                  <p className="text-body-sm mt-1">請調整價格範圍後再試</p>
                </>
              ) : (
                <p className="text-body-lg">目前條件下查無資料</p>
              )}
              <div className="flex flex-wrap justify-center gap-3 mt-4">
                {hasPriceFilter && <button type="button" className="min-h-11 px-4 rounded-xl border border-outline-variant text-primary" onClick={() => { setMinPrice(''); setMaxPrice(''); setCurrentPage(1) }}>移除價格限制</button>}
                {query && <button type="button" className="min-h-11 px-4 rounded-xl border border-outline-variant text-primary" onClick={() => { setQuery(''); doSearch('', market, marketType, dateRange, pageSize) }}>清除關鍵字</button>}
                <button type="button" className="min-h-11 px-4 rounded-xl border border-outline-variant text-primary" onClick={() => doSearch(query, market, marketType, dateRange, pageSize)}>重新查詢</button>
              </div>
            </div>
          )}
        </m.div>
      )}
      <AffiliateMarquee placement="search" />
    </div>
  )
}
