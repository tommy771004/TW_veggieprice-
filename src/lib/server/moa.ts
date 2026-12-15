import { unstable_cache } from "next/cache";
import fs from "fs";
import path from "path";
import {
  dateLabel,
  dateRange,
  isoToROC,
  normalizeMoaDate,
  periodToDays,
  rocToISO,
  subtractDays,
  todayISO,
} from "@/lib/server/dateUtils";
import type {
  ProducePrice,
  LivestockPrices,
  SeasonalItem,
  TraceabilitySummaryItem,
  ProductCostInsight,
  CostSurveyFile,
} from "@/lib/types";
import { CROP_DESCRIPTIONS, getProduceCategory, type ProduceCategory } from "@/lib/produce";
import { getCropEmoji } from "@/lib/utils";
import { resolveCountyFromMarketName as resolveCountyFromMarketDataset } from "@/lib/server/marketCountyMap";
import { DEFAULT_MARKET, ALL_MARKET_SENTINEL } from "@/lib/constants";
import { marketsMatch } from "@/lib/markets";
import { buildInterpolatedHistory } from "@/lib/server/historyAggregation";
import {
  matchesMoaCrop,
  matchesSearchKeyword,
  moaQueryName,
  moaSearchTerms,
  selectMoaCropRows,
} from "@/lib/moaCropNames";
import { makeLogger } from "@/lib/server/logger";
import { readLocalDataJson } from "@/lib/server/localData";
import {
  buildMarketOverviewTrendPoints,
  type MarketOverviewTrendValue,
} from "@/lib/server/marketOverviewCore";
import type {
  MarketOverviewTrendPoint,
  MarketOverviewTrendResult,
} from "@/lib/server/marketOverviewTypes";
import {
  fetchLivestockPorkTrend,
  type LivestockLocalData,
} from "@/lib/server/livestockFeed";
import {
  aggregateSearchRecords,
  aggregateSearchRecordsByCrop,
  type SearchWindow,
} from "@/lib/server/searchAggregation";
import { resolveMarketRegion, type MarketRegion } from "@/lib/marketRegion";
import {
  buildLivestockQuotes,
  buildSeafoodQuotes,
  seafoodMarketNames,
} from "@/lib/server/searchFeedRecords";
import {
  fetchLatestSeafoodData,
  fetchSeafoodMarketDailySummaries,
  fetchSeafoodMarketOverview,
  fetchSeafoodMarketTrend,
  type SeafoodMarketDaySummary,
} from "@/lib/server/seafoodFeed";

const log = makeLogger("moa");

const MOA_BASE =
  process.env.MOA_API_BASE_URL ??
  "https://data.moa.gov.tw/api/v1/AgriProductsTransType/";
const MOA_API_ROOT =
  process.env.MOA_API_ROOT_URL ?? "https://data.moa.gov.tw/api/v1";
const FETCH_TIMEOUT_MS = Number(process.env.MOA_FETCH_TIMEOUT_MS ?? "25000");
/** MOA API 每頁請求的最大重試次數（initial 嘗試本身不計入）。
 *  使用指數退避 + Full-Jitter 避免對半死不活的上游造成雪崩（Thundering Herd）。 */
const MOA_FETCH_RETRIES = 2;

/** MOA 農產品種類代碼（農業部 OpenData 規格） */
export const CROP_TYPE_VEG = "N04" as const; // 蔬菜
export const CROP_TYPE_FRUIT = "N05" as const; // 水果
export const CROP_TYPE_FLOWER = "N06" as const; // 花卉
/** 每批次的平行 HTTP 請求數量；數字過大會造成 Serverless 函數的並發限制 */
const MOA_PAGE_BATCH = 3 as const;

const MARKET_TYPE_OPTIONS = [
  { value: "Veg", label: "蔬菜市場", description: "蔬菜批發市場即時行情" },
  { value: "Fruit", label: "水果市場", description: "水果批發市場即時行情" },
  { value: "Flower", label: "花卉市場", description: "花卉批發市場交易行情" },
  { value: "meat", label: "肉品家禽", description: "畜產品交易行情" },
  { value: "seafood", label: "漁產市場", description: "漁產品交易行情" },
] as const;

type MarketType = (typeof MARKET_TYPE_OPTIONS)[number]["value"];

function normalizeMarketType(input: string): MarketType {
  return MARKET_TYPE_OPTIONS.some((option) => option.value === input)
    ? (input as MarketType)
    : "Veg";
}

export interface MarketTypeOption {
  value: MarketType;
  label: string;
  description: string;
}

export interface MarketOptionsResult {
  marketTypes: MarketTypeOption[];
  marketsByType: Record<MarketType, string[]>;
  defaultMarketType: MarketType;
  defaultMarket: string;
  dateRanges: Array<{ label: string; value: "1d" | "1w" | "1m" }>;
  pricePeriods: Array<"1W" | "1M" | "3M" | "1Y">;
  source: string;
  updatedAt: string;
  error?: string;
}

export interface MarketRestDay {
  marketName: string;
  date: string;
  note?: string;
}

export interface MarketRestDayResult {
  items: MarketRestDay[];
  error?: string;
}

export interface MarketWeatherObservation {
  stationName: string;
  county: string;
  observedAt: string;
  temperatureC: number | null;
  rainfallMm: number | null;
  humidityPct: number | null;
}

export interface MarketWeatherObservationResult {
  items: MarketWeatherObservation[];
  error?: string;
}

interface MOARawRecord {
  MarketName: string;
  CropCode: string;
  CropName: string;
  // The MOA API v1 endpoint may return price/quantity fields as strings in some responses;
  // using `number | string` forces callers to go through `Number()` rather than relying on implicit coercion.
  Upper_Price: number | string;
  Middle_Price: number | string;
  Lower_Price: number | string;
  Avg_Price: number | string;
  Trans_Quantity: number | string;
  TransDate: string;
}

/** Shape of one record stored in public/data/daily/YYYY-MM-DD.json by fetch-moa-data.js */
interface LocalDailyRecord {
  CropCode?: string;
  CropName?: string;
  MarketName?: string;
  Upper_Price?: number | string;
  Middle_Price?: number | string;
  Lower_Price?: number | string;
  Avg_Price?: number | string;
  Trans_Quantity?: number | string;
  TransDate?: string;
  TcType?: string;
}

export interface NormalizedPriceRecord {
  cropCode: string;
  cropName: string;
  marketName: string;
  grade: string;
  upperPrice: number;
  middlePrice: number;
  lowerPrice: number;
  avgPrice: number;
  transWeight: number;
  date: string;
}

export interface HistoryPoint {
  date: string;
  label: string;
  avgPrice: number | null;
  upperPrice: number | null;
  lowerPrice: number | null;
  volume: number | null;
  isClosed: boolean;
}

export interface FetchMarketDataResult {
  data: HistoryPoint[];
  closedDays: string[];
  error?: string;
}

export interface SearchRecordsResult {
  records: ProducePrice[];
  error?: string;
}

export type {
  MarketOverviewTrendPoint,
  MarketOverviewTrendResult,
} from "@/lib/server/marketOverviewTypes";

interface MarketDailyAggregate {
  priceSum: number;
  priceCount: number;
  volumeSum: number;
  recordCount: number;
}

interface PriceQueryOptions {
  cropName?: string;
  market?: string;
  date?: string;
  startDate?: string;
  endDate?: string;
  marketType?: string;
}

interface SearchQueryOptions extends PriceQueryOptions {
  /** Keep only markets in this region (蔬果／花卉 feeds); overrides `market`. */
  region?: MarketRegion;
  /**
   * Collapse every market into one 全國／區域均價 row per 品種 (蔬果／花卉 feeds,
   * only when no single market is selected).
   */
  groupByCrop?: boolean;
}

function parseRecord(record: MOARawRecord): NormalizedPriceRecord {
  return {
    cropCode: record.CropCode ?? "",
    cropName: record.CropName ?? "",
    marketName: record.MarketName ?? "",
    grade: "一般",
    upperPrice: Number(record.Upper_Price) || 0,
    middlePrice: Number(record.Middle_Price) || 0,
    lowerPrice: Number(record.Lower_Price) || 0,
    avgPrice: Number(record.Avg_Price) || 0,
    transWeight: Number(record.Trans_Quantity) || 0,
    date: rocToISO(record.TransDate ?? ""),
  };
}

const MAX_PAGES = 50;

function readStringField(
  record: Record<string, unknown>,
  candidates: string[],
): string {
  for (const field of candidates) {
    const value = record[field];
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }

  return "";
}

function textContainsKeyword(value: string, keyword: string): boolean {
  if (!value || !keyword) return false;
  const normalizedValue = value.replace(/\s+/g, "").toLowerCase();
  const normalizedKeyword = keyword.replace(/\s+/g, "").toLowerCase();
  return normalizedValue.includes(normalizedKeyword);
}

function readNumberField(
  record: Record<string, unknown>,
  candidates: string[],
): number | null {
  for (const field of candidates) {
    const value = record[field];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }

  return null;
}

function pickCostPerKg(record: Record<string, unknown>): number | null {
  const directCost = readNumberField(record, [
    "CostPerKg",
    "AverageCostPerKg",
    "AvgCostPerKg",
    "UnitCost",
    "Cost",
    "AverageCost",
  ]);

  if (directCost !== null && directCost > 0 && directCost < 1000) {
    return directCost;
  }

  const totalCost = readNumberField(record, [
    "TotalCost",
    "ProductionCost",
    "CostTotal",
  ]);
  const quantity = readNumberField(record, [
    "YieldKg",
    "QuantityKg",
    "ProductionQuantityKg",
  ]);

  if (
    totalCost !== null &&
    quantity !== null &&
    totalCost > 0 &&
    quantity > 0
  ) {
    const derived = totalCost / quantity;
    if (Number.isFinite(derived) && derived > 0 && derived < 1000) {
      return derived;
    }
  }

  return null;
}

function formatErrorWithCause(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (!cause || typeof cause !== "object") return err.message;
  const causeObj = cause as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof causeObj.code === "string"
    ? causeObj.code
    : typeof causeObj.name === "string"
      ? causeObj.name
      : "";
  const detail =
    typeof causeObj.message === "string" && causeObj.message !== err.message
      ? causeObj.message
      : "";
  const extra = [code, detail].filter(Boolean).join(": ");
  return extra ? `${err.message} (${extra})` : err.message;
}

/**
 * 通用重試包裝器 — 指數退避 + Full-Jitter。
 *
 * Full-Jitter 公式：delay = random(0, min(MAX_CAP, base * 2^attempt))
 * 比固定延遲更能分散重試請求，避免對已有壓力的上游再造成同步突波（Thundering Herd）。
 *
 * 僅重試 5xx / 網路層錯誤；4xx（資料不存在）直接拋出，不做無意義重試。
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  retries: number = MOA_FETCH_RETRIES,
  baseDelayMs: number = 500,
): Promise<T> {
  const MAX_DELAY_MS = 20000;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      // 4xx 是永久性錯誤（資源不存在、參數錯誤）——不重試
      if (err instanceof Error && err.message.match(/^MOA.*HTTP 4\d\d/))
        throw err;
      if (attempt === retries) break;
      const ceiling = Math.min(
        MAX_DELAY_MS,
        baseDelayMs * Math.pow(2, attempt),
      );
      const delay = Math.floor(Math.random() * ceiling);
      log.warn("fetch retry", {
        attempt: attempt + 1,
        maxRetries: retries,
        delayMs: delay,
        error: formatErrorWithCause(err),
      });
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

async function fetchMOARecords(
  params: URLSearchParams,
  maxPages: number = MAX_PAGES,
): Promise<MOARawRecord[]> {
  const fetchPage = async (
    page: number,
  ): Promise<{ records: MOARawRecord[]; hasNext: boolean }> => {
    const pageParams = new URLSearchParams(params);
    if (page > 1) pageParams.set("Page", String(page));

    const pageController = new AbortController();
    const pageTimer = setTimeout(
      () => pageController.abort(),
      FETCH_TIMEOUT_MS,
    );

    try {
      const response = await fetch(`${MOA_BASE}?${pageParams}`, {
        signal: pageController.signal,
        headers: {
          Accept: "application/json",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          Connection: "close",
        },
        cache: "no-store",
      });
      log.info("moa fetch", {
        url: `${MOA_BASE}?${pageParams}`,
        status: response.status,
      });
      if (!response.ok) throw new Error(`MOA returned HTTP ${response.status}`);
      const text = await response.text();
      // MOA 有時在維護期間以 200 回傳 HTML 錯誤頁；必須在 JSON.parse 前偵測並拋出，
      // 讓 withRetry 決定是否重試，而非讓 SyntaxError 靜默地層層上拋。
      if (text.trimStart().startsWith("<")) {
        throw new Error(
          `MOA returned HTML instead of JSON (HTTP ${response.status}): ${text.substring(0, 120).replace(/\s+/g, " ")}`,
        );
      }
      const json = JSON.parse(text) as { Data: MOARawRecord[]; Next: boolean };
      const records = json.Data ?? [];
      return { records, hasNext: !!(json.Next && records.length > 0) };
    } finally {
      clearTimeout(pageTimer);
    }
  };

  const { records: firstRecords, hasNext: firstHasNext } = await withRetry(() =>
    fetchPage(1),
  );
  if (!firstHasNext || maxPages <= 1) return firstRecords;

  const allRecords: MOARawRecord[] = [...firstRecords];
  for (let start = 2; start <= maxPages; start += MOA_PAGE_BATCH) {
    const end = Math.min(start + MOA_PAGE_BATCH - 1, maxPages);
    const batch = await Promise.all(
      Array.from({ length: end - start + 1 }, (_, i) =>
        withRetry(() => fetchPage(start + i)),
      ),
    );
    for (const { records, hasNext } of batch) {
      allRecords.push(...records);
      if (!hasNext) return allRecords;
    }
  }
  return allRecords;
}

interface MOAEndpointFetchOptions {
  /** 單次 HTTP 請求逾時（預設 FETCH_TIMEOUT_MS）。 */
  timeoutMs?: number;
  /** 每頁重試次數（預設 MOA_FETCH_RETRIES）。 */
  retries?: number;
  /** 絕對截止時間（Date.now() 毫秒）。超過即放棄，避免 Serverless 函式逾時（504）。 */
  deadline?: number;
}

async function fetchMOAEndpointRecords<T extends object>(
  endpoint: string,
  params: URLSearchParams,
  maxPages: number = MAX_PAGES,
  options: MOAEndpointFetchOptions = {},
): Promise<T[]> {
  const baseTimeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const retries = options.retries ?? MOA_FETCH_RETRIES;
  const deadline = options.deadline;

  const fetchPage = async (
    page: number,
  ): Promise<{ records: T[]; hasNext: boolean }> => {
    const pageParams = new URLSearchParams(params);
    if (page > 1) pageParams.set("Page", String(page));

    const remainingMs =
      deadline !== undefined ? deadline - Date.now() : baseTimeoutMs;
    if (remainingMs <= 0) {
      throw new Error(`MOA ${endpoint} skipped: request budget exhausted`);
    }

    const pageController = new AbortController();
    const pageTimer = setTimeout(
      () => pageController.abort(),
      Math.min(baseTimeoutMs, remainingMs),
    );

    try {
      const response = await fetch(
        `${MOA_API_ROOT}/${endpoint}/?${pageParams}`,
        {
          signal: pageController.signal,
          headers: {
            Accept: "application/json",
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            Connection: "close",
          },
          cache: "no-store",
        },
      );
      if (!response.ok)
        throw new Error(`MOA ${endpoint} returned HTTP ${response.status}`);
      const text = await response.text();
      if (text.trimStart().startsWith("<")) {
        throw new Error(
          `MOA ${endpoint} returned HTML instead of JSON (HTTP ${response.status}): ${text.substring(0, 120).replace(/\s+/g, " ")}`,
        );
      }
      const json = JSON.parse(text) as T[] | { Data?: T[]; Next?: boolean };
      // Some endpoints (ProductCost) return a bare array with no paging envelope.
      if (Array.isArray(json)) return { records: json, hasNext: false };
      const records = json.Data ?? [];
      return { records, hasNext: !!(json.Next && records.length > 0) };
    } finally {
      clearTimeout(pageTimer);
    }
  };

  const { records: firstRecords, hasNext: firstHasNext } = await withRetry(
    () => fetchPage(1),
    retries,
  );
  if (!firstHasNext || maxPages <= 1) return firstRecords;

  const allRecords: T[] = [...firstRecords];
  for (let start = 2; start <= maxPages; start += MOA_PAGE_BATCH) {
    // 有截止時間時，後續分頁是「錦上添花」：時間不夠就回傳已取得的資料。
    if (deadline !== undefined && deadline - Date.now() <= 0) break;
    const end = Math.min(start + MOA_PAGE_BATCH - 1, maxPages);
    let batch: Array<{ records: T[]; hasNext: boolean }>;
    try {
      batch = await Promise.all(
        Array.from({ length: end - start + 1 }, (_, i) =>
          withRetry(() => fetchPage(start + i), retries),
        ),
      );
    } catch (err) {
      if (deadline !== undefined) break;
      throw err;
    }
    for (const { records, hasNext } of batch) {
      allRecords.push(...records);
      if (!hasNext) return allRecords;
    }
  }
  return allRecords;
}

const FALLBACK_VEG_MARKETS = [
  "全部市場",
  "台北一",
  "台北二",
  "板橋區",
  "三重區",
  "宜蘭地區",
  "台中市",
  "南投市",
  "埔里鎮",
  "溪湖鎮",
  "西螺鎮",
  "高雄市",
  "鳳山區",
  "屏東市",
  "台東市",
  "花蓮市",
];

const FALLBACK_FRUIT_MARKETS = [
  "全部市場",
  "台北一",
  "台北二",
  "板橋區",
  "三重區",
  "宜蘭地區",
  "東勢鎮",
  "台中市",
  "嘉義市",
  "高雄市",
  "鳳山區",
  "屏東市",
  "台東市",
  "花蓮市",
  "豐原區",
  "員林鎮",
];

// 花卉批發市場名稱，需與 daily 資料裡的 MarketName 完全一致（依市場精確比對）。
const FALLBACK_FLOWER_MARKETS = [
  "全部市場",
  "台北市場",
  "台中市場",
  "彰化市場",
  "台南市場",
  "高雄市場",
];

export interface MOAMarket {
  MarketCode: string;
  MarketName: string;
}

async function fetchLivestockMarketsUncached(): Promise<string[]> {
  try {
    const localFile = path.join(
      process.cwd(),
      "public",
      "data",
      "latest-livestock.json",
    );
    const fileContent = await fs.promises.readFile(localFile, "utf-8");
    const parsed = JSON.parse(fileContent);
    const data: LivestockLocalData = parsed.data || {};

    const markets = new Set<string>(["全國平均"]);

    if (data.pork) {
      for (const r of data.pork) {
        if (r.MarketName) markets.add(r.MarketName);
      }
    }

    if (data.sheep) {
      for (const r of data.sheep) {
        if (r.name) markets.add(r.name);
      }
    }

    return Array.from(markets);
  } catch {
    return ["全國平均"];
  }
}

const fetchLivestockMarketsCached = unstable_cache(
  fetchLivestockMarketsUncached,
  ["moa-livestock-markets-v1"],
  { revalidate: 3600 },
);

export async function fetchMarkets(type: string = "Veg"): Promise<string[]> {
  const normalizedType = normalizeMarketType(type);

  if (normalizedType === "meat") {
    return fetchLivestockMarketsCached();
  }
  if (normalizedType === "seafood") {
    // Offer exactly the market names the 漁產 snapshot uses, so a picked market
    // always matches the search filter.
    try {
      const names = seafoodMarketNames(await fetchLatestSeafoodData());
      return [ALL_MARKET_SENTINEL, ...names];
    } catch (e) {
      console.error("Failed to read seafood markets", e);
      return [ALL_MARKET_SENTINEL];
    }
  }
  if (normalizedType === "Flower") {
    // MOA 的 CropMarketType 端點不含花卉市場；花卉固定為 5 個花卉批發市場，
    // 直接回傳（名稱與 daily 資料的 MarketName 一致，供精確比對）。
    return FALLBACK_FLOWER_MARKETS;
  }

  const cachedFn = unstable_cache(
    async (): Promise<string[]> => {
      const allMarkets = new Set<string>();
      allMarkets.add("全部市場");
      const params = new URLSearchParams({ CropMarketType: normalizedType });
      const records = await fetchMOAEndpointRecords<MOAMarket>(
        "CropMarketType",
        params,
        2,
      );
      for (const record of records) {
        if (record.MarketName) {
          allMarkets.add(record.MarketName);
        }
      }
      return Array.from(allMarkets);
    },
    ["moa-markets-list-v4", normalizedType],
    { revalidate: 3600 },
  );

  try {
    const list = await cachedFn();
    if (list.length <= 1) {
      if (normalizedType === "Veg") return FALLBACK_VEG_MARKETS;
      if (normalizedType === "Fruit") return FALLBACK_FRUIT_MARKETS;
      // if (normalizedType === 'Flower') return FALLBACK_FLOWER_MARKETS
    }
    return list;
  } catch (error) {
    console.error("Failed to fetch markets", error);
    if (normalizedType === "Veg") return FALLBACK_VEG_MARKETS;
    if (normalizedType === "Fruit") return FALLBACK_FRUIT_MARKETS;
    // if (normalizedType === 'Flower') return FALLBACK_FLOWER_MARKETS
    return ["全部市場"];
  }
}

const fetchMarketOptionsCached = unstable_cache(
  async (): Promise<MarketOptionsResult> => {
    const entries = await Promise.all(
      MARKET_TYPE_OPTIONS.map(async (option) => {
        const markets = await fetchMarkets(option.value);
        return [option.value, markets] as const;
      }),
    );

    const marketsByType = Object.fromEntries(entries) as Record<
      MarketType,
      string[]
    >;
    const vegMarkets = marketsByType.Veg ?? [ALL_MARKET_SENTINEL];
    const defaultMarket = vegMarkets.includes(DEFAULT_MARKET)
      ? DEFAULT_MARKET
      : (vegMarkets.find((market) => market !== ALL_MARKET_SENTINEL) ??
        ALL_MARKET_SENTINEL);

    return {
      marketTypes: [...MARKET_TYPE_OPTIONS],
      marketsByType,
      defaultMarketType: "Veg",
      defaultMarket,
      dateRanges: [
        { label: "今日", value: "1d" },
        { label: "近一週", value: "1w" },
        { label: "近一月", value: "1m" },
      ],
      pricePeriods: ["1W", "1M", "3M", "1Y"],
      source: "https://data.moa.gov.tw/api.aspx",
      updatedAt: new Date().toISOString(),
    };
  },
  ["moa-market-options-v6"],
  { revalidate: 3600 },
);

export async function fetchMarketOptions(): Promise<MarketOptionsResult> {
  try {
    return await fetchMarketOptionsCached();
  } catch (error) {
    return {
      marketTypes: [...MARKET_TYPE_OPTIONS],
      marketsByType: {
        Veg: ["全部市場"],
        Fruit: ["全部市場"],
        Flower: ["全部市場"],
        meat: ["全國平均"],
        seafood: ["全部市場"],
      },
      defaultMarketType: "Veg",
      defaultMarket: "全部市場",
      dateRanges: [
        { label: "今日", value: "1d" },
        { label: "近一週", value: "1w" },
        { label: "近一月", value: "1m" },
      ],
      pricePeriods: ["1W", "1M", "3M", "1Y"],
      source: "https://data.moa.gov.tw/api.aspx",
      updatedAt: new Date().toISOString(),
      error: error instanceof Error ? error.message : "Unknown MOA fetch error",
    };
  }
}

// MOA rest-day datasets tag each entry with a product-category code (the section of
// the market that is closed). Localize to Traditional Chinese so the UI never shows
// raw codes like "F"/"Fish". Unknown codes return undefined → no badge is rendered.
const MARKET_TYPE_LABELS: Record<string, string> = {
  V: "蔬菜",
  F: "水果",
  L: "花卉",
  Fish: "漁產",
};

function localizeMarketType(code: string | undefined): string | undefined {
  if (!code) return undefined;
  return MARKET_TYPE_LABELS[code];
}

function filterLocalRestDays(
  records: MarketRestDay[],
  market: string,
  startDate: string,
  endDate: string,
): MarketRestDay[] {
  const seen = new Set<string>();
  const items: MarketRestDay[] = [];
  for (const record of records) {
    if (!record?.marketName || !record.date) continue;
    if (record.date < startDate || record.date > endDate) continue;
    const marketName = record.marketName;
    if (
      market === "全部市場" ||
      marketName === market ||
      marketName.includes(market) ||
      market.includes(marketName)
    ) {
      const key = `${marketName}_${record.date}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        marketName,
        date: record.date,
        note: record.note,
      });
    }
  }
  items.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.marketName.localeCompare(b.marketName, "zh-TW"),
  );
  return items;
}

async function fetchMarketRestDaysUncached(
  market: string,
  startDate: string,
  endDate: string,
): Promise<MarketRestDayResult> {
  // Prefer the synced static rest-day calendar (public/data/market-rest-days.json)
  // when it covers the requested year so overseas serverless runtimes avoid MOA WCF timeouts.
  let localRecords: MarketRestDay[] = [];
  try {
    const parsed = await readLocalDataJson<MarketRestDay[]>(
      "market-rest-days.json",
    );
    if (Array.isArray(parsed) && parsed.length > 0) {
      localRecords = parsed;
      const startYear = startDate.slice(0, 4);
      if (
        localRecords.some(
          (r) => typeof r?.date === "string" && r.date.startsWith(startYear),
        )
      ) {
        return {
          items: filterLocalRestDays(localRecords, market, startDate, endDate),
        };
      }
    }
  } catch {
    // Fall through to live MOA WCF endpoints.
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    const fetchWcf = async (url: string) => {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        },
        next: { revalidate: 3600 },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
      const text = await response.text();
      if (text.startsWith("<html") || text.startsWith("<!DOCTYPE html>")) {
        throw new Error(`MOA returned HTML instead of JSON for ${url}`);
      }
      return JSON.parse(text) as { Data: any[] };
    };

    const [farmRes, fishRes] = await Promise.allSettled([
      fetchWcf("https://data.moa.gov.tw/api/v1/MarketRestDayFarmWCF/"),
      fetchWcf("https://data.moa.gov.tw/api/v1/MarketRestDayFishWCF/"),
    ]);

    clearTimeout(timer);

    if (farmRes.status === "rejected" && fishRes.status === "rejected") {
      if (localRecords.length > 0) {
        return {
          items: filterLocalRestDays(localRecords, market, startDate, endDate),
        };
      }
      throw farmRes.reason instanceof Error
        ? farmRes.reason
        : new Error("MOA rest-day upstream unavailable");
    }

    const records: any[] = [
      ...(farmRes.status === "fulfilled" ? farmRes.value?.Data || [] : []),
      ...(fishRes.status === "fulfilled" ? fishRes.value?.Data || [] : []),
    ];

    const seen = new Set<string>();
    const items: MarketRestDay[] = [];

    for (const record of records) {
      if (!record) continue;
      const marketName = record.MarkerName;
      if (!marketName) continue;

      if (
        market === "全部市場" ||
        marketName === market ||
        marketName.includes(market) ||
        market.includes(marketName)
      ) {
        const types = record.MarketTypeList || [];
        for (const type of types) {
          const years = type.YearList || [];
          for (const yr of years) {
            const yAD = Number(yr.Year) + 1911;
            if (isNaN(yAD)) continue;
            const yStr = String(yAD);
            const mList = yr.MonthList || [];
            for (const ml of mList) {
              const m = Number(ml.Month);
              if (isNaN(m)) continue;
              const mStr = String(m).padStart(2, "0");
              const restStr = ml.Rest || "";
              if (restStr.includes("無")) continue;

              const days = restStr
                .split("、")
                .map((d: string) => d.trim())
                .filter(Boolean);
              for (const d of days) {
                const dn = Number(d);
                if (isNaN(dn)) continue;
                const dateYMD = `${yStr}-${mStr}-${String(dn).padStart(2, "0")}`;

                // filter by date range
                if (dateYMD >= startDate && dateYMD <= endDate) {
                  const key = `${marketName}_${dateYMD}`;
                  if (!seen.has(key)) {
                    seen.add(key);
                    items.push({
                      marketName,
                      date: dateYMD,
                      note: localizeMarketType(type.MarketType),
                    });
                  }
                }
              }
            }
          }
        }
      }
    }

    items.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.marketName.localeCompare(b.marketName, "zh-TW"),
    );
    return { items };
  } catch (error) {
    if (localRecords.length > 0) {
      return {
        items: filterLocalRestDays(localRecords, market, startDate, endDate),
      };
    }
    return {
      items: [],
      error: error instanceof Error ? error.message : "Unknown MOA fetch error",
    };
  }
}

export async function fetchMarketRestDays(
  market: string,
  startDate: string,
  endDate: string,
): Promise<MarketRestDayResult> {
  const cachedFn = unstable_cache(
    () => fetchMarketRestDaysUncached(market, startDate, endDate),
    ["moa-market-rest-days-v2", market, startDate, endDate],
    { revalidate: 1800, tags: ["moa-market-rest-days"] },
  );

  return cachedFn();
}

function parseWeatherRecord(
  record: Record<string, unknown>,
  rainfallOnly: boolean,
): MarketWeatherObservation {
  return {
    stationName: readStringField(record, [
      "StationName",
      "SiteName",
      "Station",
      "Station_name",
    ]),
    county: readStringField(record, ["CountyName", "County", "City", "CITY"]),
    observedAt: normalizeMoaDate(
      readStringField(record, [
        "ObserveTime",
        "ObsTime",
        "DataDate",
        "TransDate",
        "TIME",
      ]),
    ),
    temperatureC: rainfallOnly
      ? null
      : readNumberField(record, ["AirTemperature", "Temperature", "TEMP"]),
    rainfallMm: readNumberField(record, [
      "DailyRainfall",
      "Rainfall",
      "RAIN",
      "Precipitation",
      "H_24R",
    ]),
    humidityPct: rainfallOnly
      ? null
      : readNumberField(record, ["RelativeHumidity", "Humidity", "RH", "HUMD"]),
  };
}

export async function fetchMarketWeatherObservations(
  county: string,
  limit: number = 20,
): Promise<MarketWeatherObservationResult> {
  const normalizedLimit = Math.max(1, Math.min(Math.floor(limit), 100));
  const cachedFn = unstable_cache(
    async (): Promise<MarketWeatherObservation[]> => {
      const params = new URLSearchParams();
      if (county) params.set("CITY", county);

      const [weatherRecords, rainfallRecords] = await Promise.all([
        fetchMOAEndpointRecords<Record<string, unknown>>(
          "AutoWeatherStationType",
          params,
          2,
        ),
        fetchMOAEndpointRecords<Record<string, unknown>>(
          "AutoRainfallStationType",
          params,
          2,
        ),
      ]);

      return [
        ...weatherRecords.map((r) => parseWeatherRecord(r, false)),
        ...rainfallRecords.map((r) => parseWeatherRecord(r, true)),
      ].filter((item) => item.stationName);
    },
    ["moa-weather-by-county-v2", county],
    { revalidate: 900, tags: ["moa-weather-observations"] },
  );

  try {
    const items = await cachedFn();
    return { items: items.slice(0, normalizedLimit) };
  } catch (error) {
    return {
      items: [],
      error: error instanceof Error ? error.message : "Unknown MOA fetch error",
    };
  }
}

export function resolveCountyFromMarketName(marketName: string): string {
  return resolveCountyFromMarketDataset(marketName);
}

/** 溯源 / 成本查詢的整體時間預算，需小於路由的 maxDuration。 */
const TRACE_BUDGET_MS = 20000;
const TRACE_REQUEST_TIMEOUT_MS = 9000;
const COST_BUDGET_MS = 20000;
const COST_REQUEST_TIMEOUT_MS = 12000;

// Friendly names for the upstream traceability systems, so the UI never shows raw
// API endpoint identifiers in the "來源" field.
const TRACE_SOURCE_LABELS: Record<string, string> = {
  TWAgriProductsTraceabilityType_ProductInfo: "臺灣農產品生產追溯（QR Code）",
  AgriProductsTraceabilityType: "產銷履歷（TAP）",
};

export async function fetchTraceabilitySummary(
  cropName: string,
  limit: number = 5,
): Promise<{ items: TraceabilitySummaryItem[]; error?: string }> {
  const normalizedLimit = Math.max(1, Math.min(Math.floor(limit), 10));

  const cachedFn = unstable_cache(
    async (): Promise<TraceabilitySummaryItem[]> => {
      const endpoints = [
        "TWAgriProductsTraceabilityType_ProductInfo",
        "AgriProductsTraceabilityType",
      ];
      const variants: Array<{
        query: Record<string, string>;
        maxPages: number;
        fallback?: boolean;
      }> = [
        { query: { Product: cropName }, maxPages: 2 },
        { query: { ProductName: cropName }, maxPages: 2 },
        { query: { CropName: cropName }, maxPages: 2 },
        { query: { Keyword: cropName }, maxPages: 2 },
        // Unfiltered fallback can be expensive. Only use it as a last resort.
        { query: {}, maxPages: 1, fallback: true },
      ];

      // Pre-normalize once — avoids repeated regex + toLowerCase per record in tight loops.
      const normalizedCropKeyword = cropName.replace(/\s+/g, "").toLowerCase();
      const matchesCrop = (value: string) =>
        value.replace(/\s+/g, "").toLowerCase().includes(normalizedCropKeyword);

      const records: Array<Record<string, unknown> & { __source?: string }> =
        [];
      let matchedCount = 0;
      let successCount = 0;
      let lastError: unknown;

      // 整體時間預算：原本最多 10 次「依序」請求 × 25s 逾時 × 3 次嘗試，
      // 遠超過 Vercel 函式上限而造成 504。現在同一端點的參數組合平行送出，
      // 並以單一截止時間約束全部請求。
      const deadline = Date.now() + TRACE_BUDGET_MS;
      const fetchOpts: MOAEndpointFetchOptions = {
        timeoutMs: TRACE_REQUEST_TIMEOUT_MS,
        retries: 0,
        deadline,
      };

      const ingest = (endpoint: string, batch: Record<string, unknown>[]) => {
        for (const item of batch) {
          const product = readStringField(item, [
            "Product",
            "ProductName",
            "CropName",
            "品名",
            "作物名稱",
          ]);
          if (matchesCrop(product)) matchedCount++;
          records.push({ ...item, __source: endpoint });
        }
      };

      const toParams = (query: Record<string, string>) => {
        const params = new URLSearchParams();
        Object.entries(query).forEach(([key, value]) => params.set(key, value));
        return params;
      };

      for (const endpoint of endpoints) {
        if (Date.now() >= deadline) break;

        const filtered = variants.filter((v) => !v.fallback);
        const settled = await Promise.allSettled(
          filtered.map((variant) =>
            fetchMOAEndpointRecords<Record<string, unknown>>(
              endpoint,
              toParams(variant.query),
              variant.maxPages,
              fetchOpts,
            ),
          ),
        );
        for (const result of settled) {
          if (result.status === "fulfilled") {
            successCount++;
            ingest(endpoint, result.value);
          } else {
            lastError = result.reason;
          }
        }

        if (matchedCount >= normalizedLimit) break;
      }

      // Unfiltered fallback can be expensive. Only use it as a last resort.
      if (records.length === 0 && Date.now() < deadline) {
        const fallback = variants.find((v) => v.fallback);
        if (fallback) {
          for (const endpoint of endpoints) {
            if (Date.now() >= deadline) break;
            try {
              const batch = await fetchMOAEndpointRecords<
                Record<string, unknown>
              >(endpoint, toParams(fallback.query), fallback.maxPages, fetchOpts);
              successCount++;
              ingest(endpoint, batch);
              if (records.length > 0) break;
            } catch (err) {
              lastError = err;
            }
          }
        }
      }

      // 所有上游請求都失敗時拋出錯誤，避免把「空結果」快取 6 小時。
      if (successCount === 0) {
        throw lastError instanceof Error
          ? lastError
          : new Error("MOA traceability upstream unavailable");
      }

      const dedup = new Map<string, TraceabilitySummaryItem>();

      for (const record of records) {
        const productName = readStringField(record, [
          "Product",
          "ProductName",
          "CropName",
          "品名",
          "作物名稱",
        ]);
        if (!matchesCrop(productName)) continue;

        const producerName =
          readStringField(record, [
            "ProducerName",
            "FarmerName",
            "Producer",
            "生產者",
          ]) || "未揭露";
        const traceCode =
          readStringField(record, [
            "TraceCode",
            "TraceabilityCode",
            "QRCode",
            "溯源編號",
          ]) || "未揭露";
        const county =
          readStringField(record, [
            "Place",
            "CountyName",
            "County",
            "City",
            "縣市",
          ]) || "未知";
        const mark =
          readStringField(record, ["Mark", "認驗證", "標章"]) || undefined;
        const sourceSystem = TRACE_SOURCE_LABELS[record.__source ?? ""] ?? "農產品溯源資訊";

        const key = `${productName}_${producerName}_${traceCode}`;
        if (dedup.has(key)) continue;

        dedup.set(key, {
          productName,
          producerName,
          traceCode,
          county,
          sourceSystem,
          mark,
        });

        if (dedup.size >= normalizedLimit) break;
      }

      return Array.from(dedup.values());
    },
    ["moa-traceability-summary-v2", cropName, String(normalizedLimit)],
    { revalidate: 21600 },
  );

  try {
    const items = await cachedFn();
    return { items };
  } catch (error) {
    return {
      items: [],
      error: error instanceof Error ? error.message : "Unknown MOA fetch error",
    };
  }
}

export async function fetchProductCostInsight(
  cropName: string,
): Promise<{ insight: ProductCostInsight | null; error?: string }> {
  const cachedFn = unstable_cache(
    async (): Promise<ProductCostInsight | null> => {
      // ProductName is the only param ProductCost actually filters on (CropName /
      // Keyword are ignored and return the unfiltered first page, which used to
      // win the loop). Try the site name, then its MOA 品名 (高麗菜 → 甘藍).
      const costKeywords = [...new Set([cropName, moaQueryName(cropName)])];
      const variants: Record<string, string>[] = [
        ...costKeywords.map((k) => ({ ProductName: k })),
        {},
      ];

      const deadline = Date.now() + COST_BUDGET_MS;
      let rows: Record<string, unknown>[] = [];
      let successCount = 0;
      let lastError: unknown;
      for (const variant of variants) {
        if (Date.now() >= deadline) break;
        const params = new URLSearchParams();
        Object.entries(variant).forEach(([key, value]) =>
          params.set(key, value),
        );
        try {
          rows = await fetchMOAEndpointRecords<Record<string, unknown>>(
            "ProductCost",
            params,
            3,
            { timeoutMs: COST_REQUEST_TIMEOUT_MS, retries: 1, deadline },
          );
          successCount++;
        } catch (err) {
          // 一個參數組合失敗不代表整個 API 失敗，繼續嘗試下一個。
          lastError = err;
          continue;
        }
        if (rows.length > 0) break;
      }

      // 全部失敗才拋出（不快取），讓路由回傳降級結果，而非把 null 快取 6 小時。
      if (successCount === 0) {
        throw lastError instanceof Error
          ? lastError
          : new Error("MOA ProductCost upstream unavailable");
      }

      const samples: number[] = [];
      const costFiles: CostSurveyFile[] = [];

      for (const row of rows) {
        const productName = readStringField(row, [
          "CropName",
          "ProductName",
          "品名",
          "作物名稱",
        ]);
        // 文旦 → 文旦柚 / 高麗菜 → 二期作甘藍: accept the site name or its MOA 品名;
        // skip blank forms and filled-in samples, which aren't cost reports.
        if (
          productName &&
          (!costKeywords.some((k) => textContainsKeyword(productName, k)) ||
            /範例|空白表/.test(productName))
        )
          continue;

        const cost = pickCostPerKg(row);
        if (cost !== null) {
          samples.push(cost);
        }

        // Collect PDF links from ProductCost API
        const pdfUrl = readStringField(row, [
          "成本檔URL",
          "CostFileUrl",
          "FileUrl",
          "Url",
        ]);
        // 年度 arrives as a number (2022); a string-only read dropped every file.
        const year = Math.trunc(readNumberField(row, ["年度", "Year"]) ?? 0);
        const group =
          readStringField(row, ["群組", "Group", "GroupName"]) || "";
        if (pdfUrl && year > 0) {
          costFiles.push({
            cropName: productName || cropName,
            year,
            pdfUrl,
            group,
          });
        }
      }

      if (samples.length === 0 && costFiles.length === 0) {
        return null;
      }

      const avg =
        samples.length > 0
          ? samples.reduce((sum, v) => sum + v, 0) / samples.length
          : null;
      const min = samples.length > 0 ? Math.min(...samples) : null;
      const max = samples.length > 0 ? Math.max(...samples) : null;

      return {
        cropName,
        avgCostPerKg: avg !== null ? Math.round(avg * 10) / 10 : null,
        minCostPerKg: min !== null ? Math.round(min * 10) / 10 : null,
        maxCostPerKg: max !== null ? Math.round(max * 10) / 10 : null,
        sampleSize: samples.length,
        unit: "元/公斤",
        costFiles: costFiles.length > 0 ? costFiles : undefined,
      };
    },
    ["moa-product-cost-insight-v4", cropName],
    { revalidate: 21600 },
  );

  try {
    const insight = await cachedFn();
    return { insight };
  } catch (error) {
    return {
      insight: null,
      error: error instanceof Error ? error.message : "Unknown MOA fetch error",
    };
  }
}

interface OpenDataRecord {
  交易日期: string;
  種類代碼: string;
  作物代號: string;
  作物名稱: string;
  市場代號: string;
  市場名稱: string;
  上價: number;
  中價: number;
  下價: number;
  平均價: number;
  交易量: number;
}


// Seafood feed implementations live in seafoodFeed.ts (re-exported at bottom).


async function fetchRecentOpenDataUncached(): Promise<
  (NormalizedPriceRecord & { _typeCode?: string })[]
> {
  let staleLocalRecords: (NormalizedPriceRecord & { _typeCode?: string })[] | null = null;
  let staleLocalDate = "";

  try {
    const parsed = await readLocalDataJson<{
      metadata?: { lastUpdated?: string };
      data: LocalDailyRecord[];
    }>("latest-opendata.json");

    const mapped = Array.isArray(parsed.data)
      ? parsed.data.map((d: LocalDailyRecord) => ({
          cropCode: d.CropCode ?? "",
          cropName: d.CropName ?? "",
          marketName: d.MarketName ?? "",
          grade: "一般",
          upperPrice: Number(d.Upper_Price) || 0,
          middlePrice: Number(d.Middle_Price) || 0,
          lowerPrice: Number(d.Lower_Price) || 0,
          avgPrice: Number(d.Avg_Price) || 0,
          transWeight: Number(d.Trans_Quantity) || 0,
          date: rocToISO(d.TransDate ?? ""),
          _typeCode: d.TcType,
        }))
      : [];

    if (mapped.length > 0 && parsed.metadata?.lastUpdated) {
      const lastUpdatedDate = parsed.metadata.lastUpdated.split("T")[0];
      const today = todayISO();

      if (lastUpdatedDate >= subtractDays(today, 3)) {
        console.log("Using local JSON data:", lastUpdatedDate);
        return mapped;
      }

      staleLocalRecords = mapped;
      staleLocalDate = lastUpdatedDate;
      console.log(
        `Local JSON is old (${lastUpdatedDate}), trying live API with local fallback`,
      );
    } else if (mapped.length > 0) {
      staleLocalRecords = mapped;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(
        "Failed to read local latest-opendata.json:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  try {
    const live = await fetchRecentOpenDataLive();
    if (live.length > 0) return live;
  } catch (err) {
    if (staleLocalRecords) {
      log.warn("live OpenData failed, falling back to stale local JSON", {
        lastUpdatedDate: staleLocalDate || "unknown",
        error: formatErrorWithCause(err),
      });
      return staleLocalRecords;
    }
    throw err;
  }

  if (staleLocalRecords) {
    return staleLocalRecords;
  }
  return [];
}

async function fetchRecentOpenDataLiveUncached(): Promise<
  (NormalizedPriceRecord & { _typeCode?: string })[]
> {
  const url =
    "https://data.moa.gov.tw/Service/OpenData/FromM/FarmTransData.aspx";
  const timeoutMs = process.env.MOA_FETCH_TIMEOUT_MS
    ? parseInt(process.env.MOA_FETCH_TIMEOUT_MS, 10)
    : 25000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Connection: "close",
      },
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`OpenData HTTP ${res.status}`);
    const text = await res.text();
    try {
      const data = JSON.parse(text) as OpenDataRecord[];
      return data.map((d) => ({
        cropCode: d.作物代號 ?? "",
        cropName: d.作物名稱 ?? "",
        marketName: d.市場名稱 ?? "",
        grade: "一般",
        upperPrice: d.上價 || 0,
        middlePrice: d.中價 || 0,
        lowerPrice: d.下價 || 0,
        avgPrice: d.平均價 || 0,
        transWeight: d.交易量 || 0,
        date: rocToISO(d.交易日期 ?? ""),
        _typeCode: d.種類代碼,
      }));
    } catch (parseError) {
      throw new Error(`OpenData Parse Error`);
    }
  } finally {
    clearTimeout(timer);
  }
}

// The recent OpenData feed (~7000 records, ~1.4MB) is the shared baseline source for
// movers, the search list and cross-market compare. The upstream live fetch is slow
// (~15-19s), so memoize it across requests — without this, every one of those
// endpoints re-pays the full fetch on each call. Data refreshes daily, so a 30-min
// TTL is safe and cuts warm latency from ~18s to sub-second.
//
// The live fallback stays inside unstable_cache: its no-store fetch must not run
// directly in an ISR/static page render, which would fail the render.
const fetchRecentOpenDataLive = unstable_cache(
  fetchRecentOpenDataLiveUncached,
  ["moa-recent-opendata"],
  { revalidate: 1800, tags: ["moa-recent-opendata"] },
);

// The result as a whole is memoized in-process rather than with unstable_cache:
// it is ~2.5MB, over the Next.js data cache's 2MB item limit, so unstable_cache
// never stored it and every call recomputed. Like unstable_cache, an expired entry keeps
// being served while one background refresh runs, and a failed refresh keeps the
// previous value. A new deployment (the daily data sync) starts with empty memory.
// Callers must treat the returned records as read-only.
type RecentOpenDataRecord = NormalizedPriceRecord & { _typeCode?: string };

const RECENT_OPENDATA_TTL_MS = 30 * 60 * 1000;
let recentOpenData: { at: number; records: RecentOpenDataRecord[] } | null = null;
let recentOpenDataInflight: Promise<RecentOpenDataRecord[]> | null = null;

function refreshRecentOpenData(): Promise<RecentOpenDataRecord[]> {
  recentOpenDataInflight ??= fetchRecentOpenDataUncached()
    .then((records) => {
      recentOpenData = { at: Date.now(), records };
      return records;
    })
    .finally(() => {
      recentOpenDataInflight = null;
    });
  return recentOpenDataInflight;
}

export async function fetchRecentOpenData(): Promise<RecentOpenDataRecord[]> {
  if (!recentOpenData) return refreshRecentOpenData();
  if (Date.now() - recentOpenData.at > RECENT_OPENDATA_TTL_MS) {
    refreshRecentOpenData().catch(() => {
      // Keep serving the previous value; the next request retries.
    });
  }
  return recentOpenData.records;
}

/** Drop the memoized recent OpenData so the next read re-fetches (browser reload). */
export function invalidateRecentOpenData(): void {
  recentOpenData = null;
}

/**
 * Resolve a crop's display category using the MOA 種類代碼 (N04/N05/N06) from recent
 * data, which is authoritative — many flower names carry no flower keyword (康乃馨,
 * 洋桔梗…) and some fruits/vegetables match the wrong keyword, so name-only guessing
 * misclassifies them. Crops absent from the produce feed (meat/seafood) fall back to
 * name-based classification. See getProduceCategory.
 */
export async function resolveCropCategory(
  cropName: string,
): Promise<ProduceCategory> {
  try {
    const records = await fetchRecentOpenData();
    const match = records.find((r) => r.cropName === cropName);
    if (match?._typeCode) {
      return getProduceCategory(cropName, match._typeCode);
    }
  } catch {
    // fall through to name-only classification
  }
  return getProduceCategory(cropName);
}

/**
 * Distinct flower (N06) crop names from recent data, most-traded first. Used by the
 * flower category hub, which can't rely on the static COMMON_CROPS list (it holds only
 * a few flower names) — real flower products are data-driven and change over time.
 */
export async function fetchFlowerCropNames(): Promise<string[]> {
  try {
    const records = await fetchRecentOpenData();
    const volume = new Map<string, number>();
    for (const r of records) {
      if (r._typeCode !== CROP_TYPE_FLOWER || !r.cropName) continue;
      volume.set(r.cropName, (volume.get(r.cropName) ?? 0) + (r.transWeight || 0));
    }
    return [...volume.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name);
  } catch {
    return [];
  }
}

export async function fetchPriceRecords(
  options: PriceQueryOptions,
): Promise<{ records: NormalizedPriceRecord[]; error?: string }> {
  const date = options.date ?? todayISO();
  const startDate = options.startDate ?? date;
  const endDate = options.endDate ?? date;

  // 1. Check if we can satisfy the query completely using our structured daily JSON files.
  // The daily files contain ALL markets and ALL crops.
  // By using this, we bypass the MOA API v1 limit of 1000 records.
  try {
    const dailyRecords = await fetchLocalDailyData(
      startDate,
      endDate,
      options.cropName,
      options.market,
      options.marketType,
    );
    if (dailyRecords && dailyRecords.length > 0) {
      // If we found records in our daily files, return them.
      // We assume if daily files exist for the range, they are complete.
      return { records: dailyRecords };
    }
  } catch (err) {
    console.warn(
      "fetchLocalDailyData failed:",
      err instanceof Error ? err.message : String(err),
    );
  }

  // 2. If daily files weren't available or returned empty (maybe dates are from today and not synced yet),
  // fallback to the recent OpenData JSON (covers latest 4~7 days) if applicable.
  const today = todayISO();
  const latestOpenDataDate = subtractDays(today, 5); // buffer
  if (startDate >= latestOpenDataDate) {
    try {
      const allRecordsRaw = await fetchRecentOpenData();
      let filteredData = allRecordsRaw;
      if (options.marketType) {
        if (options.marketType === "Veg")
          filteredData = filteredData.filter(
            (d) => d._typeCode === CROP_TYPE_VEG,
          );
        else if (options.marketType === "Fruit")
          filteredData = filteredData.filter(
            (d) => d._typeCode === CROP_TYPE_FRUIT,
          );
        else if (options.marketType === "Flower")
          filteredData = filteredData.filter(
            (d) => d._typeCode === CROP_TYPE_FLOWER,
          );
      }
      let filtered = filteredData
        .filter((r) => r.date >= startDate && r.date <= endDate)
        .map((r) => {
          const { _typeCode, ...rest } = r;
          return rest;
        });
      if (options.market && options.market !== "全部市場") {
        filtered = filtered.filter((r) => r.marketName === options.market);
      }
      if (options.cropName) {
        filtered = filtered.filter(
          (r) =>
            r.cropName === options.cropName ||
            r.cropName.includes(options.cropName!),
        );
      }
      return { records: filtered };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        console.log(
          `fetchRecentOpenData: timeout (${process.env.MOA_FETCH_TIMEOUT_MS || 10000}ms), falling back to v1`,
        );
      } else {
        console.warn(
          "fetchRecentOpenData failed:",
          error instanceof Error ? error.message : String(error),
        );
      }
      // fallback to v1 API
    }
  }

  // 3. Ultimate Fallback: MOA v1 API requests.
  const params = new URLSearchParams({
    Start_time: isoToROC(startDate),
    End_time: isoToROC(endDate),
  });

  if (options.market && options.market !== "全部市場") {
    params.set("MarketName", options.market);
  }

  if (options.marketType) {
    if (options.marketType === "Veg") {
      params.set("TcType", CROP_TYPE_VEG);
    } else if (options.marketType === "Fruit") {
      params.set("TcType", CROP_TYPE_FRUIT);
    } else if (options.marketType === "Flower") {
      // MOA 的 v1/OpenData 端點不供應花卉；此分支通常取不到資料，
      // 花卉一律由本地 daily 檔（fetchLocalDailyData）供應。
      params.set("TcType", CROP_TYPE_FLOWER);
    }
  }

  if (options.cropName) {
    params.set("CropName", options.cropName);
  }

  try {
    const records = await fetchMOARecords(params);
    return { records: records.map(parseRecord) };
  } catch (error) {
    return {
      records: [],
      error: error instanceof Error ? error.message : "Unknown MOA fetch error",
    };
  }
}

async function fetchLocalDailyData(
  startDate: string,
  endDate: string,
  cropName?: string,
  market?: string,
  marketType?: string,
): Promise<NormalizedPriceRecord[] | null> {
  // We don't check for directory existence to avoid synchronous blocking. If missing, subsequent reads will throw ENOENT.

  const datesToFetch: string[] = [];
  let current = new Date(startDate);
  const end = new Date(endDate);

  while (current <= end) {
    datesToFetch.push(current.toISOString().split("T")[0]);
    current.setDate(current.getDate() + 1);
  }

  if (datesToFetch.length === 0) return null;

  let missingAnyFile = false;

  const results = await Promise.all(
    datesToFetch.map(async (isoDate) => {
      try {
        const parsed = await readLocalDataJson<LocalDailyRecord[]>(
          `daily/${isoDate}.json`,
        );
        const records: NormalizedPriceRecord[] = [];

        for (const d of parsed) {
          if (cropName && d.CropName !== cropName) continue;
          if (market && market !== "全部市場" && d.MarketName !== market)
            continue;
          if (marketType) {
            if (marketType === "Veg" && d.TcType !== CROP_TYPE_VEG) continue;
            if (marketType === "Fruit" && d.TcType !== CROP_TYPE_FRUIT)
              continue;
            if (marketType === "Flower" && d.TcType !== CROP_TYPE_FLOWER)
              continue;
          }

          records.push({
            cropCode: d.CropCode ?? "",
            cropName: d.CropName ?? "",
            marketName: d.MarketName ?? "",
            grade: "一般",
            upperPrice: Number(d.Upper_Price) || 0,
            middlePrice: Number(d.Middle_Price) || 0,
            lowerPrice: Number(d.Lower_Price) || 0,
            avgPrice: Number(d.Avg_Price) || 0,
            transWeight: Number(d.Trans_Quantity) || 0,
            date: rocToISO(d.TransDate ?? ""),
          });
        }
        return records;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          // Today's file may not exist yet if the daily job hasn't run yet.
          // Treat a missing today-or-future date as "no data" rather than a full cache miss,
          // so prior-day local files are still used and avoid hitting MOA API unnecessarily.
          if (isoDate < todayISO()) {
            missingAnyFile = true;
          }
        } else {
          console.warn(
            `Failed to read daily file ${isoDate}.json`,
            err instanceof Error ? err.message : String(err),
          );
          missingAnyFile = true;
        }
        return [];
      }
    }),
  );

  if (missingAnyFile) return null; // If a historical file is missing, fallback to API
  return results.flat();
}

export async function fetchMarketWindowRecords(
  market: string,
  startDate: string,
  endDate: string,
  marketType?: string,
): Promise<{ records: NormalizedPriceRecord[]; error?: string }> {
  const result = await fetchPriceRecords({
    market,
    startDate,
    endDate,
    marketType,
  });
  return { records: result.records, error: result.error };
}

function processRawRecordsToResult(
  rawRecords: MOARawRecord[],
  startDate: string,
  endDate: string,
): FetchMarketDataResult {
  if (!rawRecords.length) {
    return {
      data: [],
      closedDays: [],
      error: "查無此作物的交易資料",
    };
  }

  return buildInterpolatedHistory({
    records: rawRecords.map(parseRecord),
    dates: dateRange(startDate, endDate),
    labelForDate: dateLabel,
  });
}

// History local-first source. Serves from the synced daily files (public/data/daily)
// so the heavy 30-day history endpoint avoids the live API on cache misses.
//
// Unlike fetchLocalDailyData (which bails to the API if ANY day's file is missing),
// history MUST tolerate missing days: a 休市 / 公休 / weekend has no daily file by
// design, and a 30-day window almost always contains some — so a strict reader would
// never use local. Missing days are simply left out; buildInterpolatedHistory marks
// them isClosed (休市), which is exactly the desired behavior.
//
// Returns `{ result, isFresh }` whenever local files contain rows for the crop:
//   - `isFresh === true`  → newest file is within 5 days of endDate; serve directly
//   - `isFresh === false` → sync looks stale; callers try live v1 API first and fall
//                           back to `result` if MOA upstream is unreachable (no 502).
async function readLocalDailyHistory(
  cropName: string,
  market: string,
  startDate: string,
  endDate: string,
): Promise<{ result: FetchMarketDataResult; isFresh: boolean } | null> {
  try {
    const dates = dateRange(startDate, endDate);
    const records: NormalizedPriceRecord[] = [];
    let newestFile = "";

    await Promise.all(
      dates.map(async (iso) => {
        try {
          const parsed = await readLocalDataJson<LocalDailyRecord[]>(
            `daily/${iso}.json`,
          );
          if (iso > newestFile) newestFile = iso;
          for (const d of parsed) {
            if (!matchesMoaCrop(cropName, d.CropName ?? "")) continue;
            if (market && market !== "全部市場" && d.MarketName !== market)
              continue;
            records.push({
              cropCode: d.CropCode ?? "",
              cropName: d.CropName ?? "",
              marketName: d.MarketName ?? "",
              grade: "一般",
              upperPrice: Number(d.Upper_Price) || 0,
              middlePrice: Number(d.Middle_Price) || 0,
              lowerPrice: Number(d.Lower_Price) || 0,
              avgPrice: Number(d.Avg_Price) || 0,
              transWeight: Number(d.Trans_Quantity) || 0,
              date: rocToISO(d.TransDate ?? ""),
            });
          }
        } catch {
          // Missing file: 休市/未營業 or not-yet-synced — tolerate, leave the day out.
        }
      }),
    );

    const cropRecords = selectMoaCropRows(cropName, records, (r) => r.cropName);
    if (cropRecords.length === 0) return null;

    const isFresh =
      newestFile !== "" && newestFile >= subtractDays(endDate, 5);
    return {
      result: buildInterpolatedHistory({
        records: cropRecords,
        dates,
        labelForDate: dateLabel,
      }),
      isFresh,
    };
  } catch {
    return null; // fall through to the live API path
  }
}

export async function fetchLocalMarketDataByDates(
  cropName: string,
  market: string,
  startDate: string,
  endDate: string,
): Promise<FetchMarketDataResult> {
  const local = await readLocalDailyHistory(cropName, market, startDate, endDate)
  if (local) return local.result

  return {
    data: [],
    closedDays: [],
    error: '靜態行情資料尚未同步',
  }
}

export async function fetchMarketData(
  cropName: string,
  market: string,
  period: string,
): Promise<FetchMarketDataResult> {
  const endDate = todayISO();
  const startDate = subtractDays(endDate, periodToDays(period));

  const cachedFn = unstable_cache(
    async (): Promise<FetchMarketDataResult> => {
      const local = await readLocalDailyHistory(
        cropName,
        market,
        startDate,
        endDate,
      );
      if (local?.isFresh) return local.result;

      const params = new URLSearchParams({
        Start_time: isoToROC(startDate),
        End_time: isoToROC(endDate),
        CropName: moaQueryName(cropName),
      });

      if (market && market !== "全部市場") {
        params.set("MarketName", market);
      }

      let rawRecords: MOARawRecord[];

      try {
        rawRecords = await fetchMOARecords(params);
      } catch (error) {
        if (local) {
          log.warn("live history failed, falling back to stale local daily data", {
            cropName,
            market: market || "全部市場",
            error: formatErrorWithCause(error),
          });
          return local.result;
        }
        return {
          data: [],
          closedDays: [],
          error:
            error instanceof Error ? error.message : "Unknown MOA fetch error",
        };
      }

      // MOA's CropName is a substring match (薑 → 紅薑花); keep only this crop's 品名.
      const liveResult = processRawRecordsToResult(
        selectMoaCropRows(cropName, rawRecords, (r) => r.CropName ?? ""),
        startDate,
        endDate,
      );
      if (liveResult.error && local) return local.result;
      return liveResult;
    },
    ["moa-market-data-v1", cropName, market, period, endDate],
    { revalidate: 120, tags: [`history-${cropName}`] },
  );

  return cachedFn();
}

export async function fetchMarketDataByDates(
  cropName: string,
  market: string,
  startDate: string,
  endDate: string,
): Promise<FetchMarketDataResult> {
  const cachedFn = unstable_cache(
    async (): Promise<FetchMarketDataResult> => {
      const local = await readLocalDailyHistory(
        cropName,
        market,
        startDate,
        endDate,
      );
      if (local?.isFresh) return local.result;

      const params = new URLSearchParams({
        Start_time: isoToROC(startDate),
        End_time: isoToROC(endDate),
        CropName: moaQueryName(cropName),
      });

      if (market && market !== "全部市場") {
        params.set("MarketName", market);
      }

      let rawRecords: MOARawRecord[];

      try {
        rawRecords = await fetchMOARecords(params);
      } catch (error) {
        if (local) {
          log.warn("live history range failed, falling back to stale local daily data", {
            cropName,
            market: market || "全部市場",
            error: formatErrorWithCause(error),
          });
          return local.result;
        }
        return {
          data: [],
          closedDays: [],
          error:
            error instanceof Error ? error.message : "Unknown MOA fetch error",
        };
      }

      // MOA's CropName is a substring match (薑 → 紅薑花); keep only this crop's 品名.
      const liveResult = processRawRecordsToResult(
        selectMoaCropRows(cropName, rawRecords, (r) => r.CropName ?? ""),
        startDate,
        endDate,
      );
      if (liveResult.error && local) return local.result;
      return liveResult;
    },
    ["moa-market-data-range-v1", cropName, market, startDate, endDate],
    { revalidate: 120, tags: [`history-${cropName}`] },
  );

  return cachedFn();
}

// Bulk source for fetchSearchRecords. The MOA v1 API caps responses at 1000
// records, so a broad (multi-crop) multi-day query returns only the most recent
// day — leaving no previous-day baseline and collapsing every priceChange to 0.
// For recent windows we prefer the uncapped OpenData feed (same source the movers
// endpoint uses), which returns the last few trading days in full. Falls back to
// the capped path when OpenData is unavailable or doesn't cover the window.
async function fetchSearchBulkRecords(
  options: PriceQueryOptions,
): Promise<{ records: NormalizedPriceRecord[]; error?: string }> {
  const endDate = options.endDate ?? options.date ?? todayISO();
  const startDate = options.startDate ?? endDate;
  const latestOpenDataDate = subtractDays(todayISO(), 5);

  if (endDate >= latestOpenDataDate) {
    try {
      const recent = await fetchRecentOpenData();
      let filtered = recent.filter(
        (r) => r.date >= startDate && r.date <= endDate,
      );
      if (options.marketType === "Veg") {
        filtered = filtered.filter((r) => r._typeCode === CROP_TYPE_VEG);
      } else if (options.marketType === "Fruit") {
        filtered = filtered.filter((r) => r._typeCode === CROP_TYPE_FRUIT);
      } else if (options.marketType === "Flower") {
        filtered = filtered.filter((r) => r._typeCode === CROP_TYPE_FLOWER);
      }
      if (options.market && options.market !== "全部市場") {
        filtered = filtered.filter((r) => r.marketName === options.market);
      }
      if (options.cropName) {
        const keyword = options.cropName;
        filtered = filtered.filter((r) =>
          matchesSearchKeyword(keyword, r.cropName),
        );
      }
      // Need at least two distinct trading days for a real baseline; otherwise
      // fall through to the v1 path which may reach further back.
      const distinctDates = new Set(filtered.map((r) => r.date));
      if (filtered.length > 0 && distinctDates.size > 1) {
        return { records: filtered.map(({ _typeCode, ...rest }) => rest) };
      }
    } catch {
      // fall through to the capped v1 path
    }
  }

  if (!options.cropName) return fetchPriceRecords(options);

  // A colloquial keyword (高麗菜) has no rows under its own name, so also
  // request each alias base (甘藍) and keep the union, deduped.
  const keyword = options.cropName;
  const results = await Promise.all(
    moaSearchTerms(keyword).map((cropName) =>
      fetchPriceRecords({ ...options, cropName }),
    ),
  );
  const seen = new Set<string>();
  const records = results
    .flatMap((r) => r.records)
    .filter((r) => {
      if (!matchesSearchKeyword(keyword, r.cropName)) return false;
      const key = `${r.cropCode}|${r.cropName}|${r.marketName}|${r.grade}|${r.date}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const error =
    records.length === 0 ? results.find((r) => r.error)?.error : undefined;
  return error ? { records, error } : { records };
}

/**
 * One representative row per 品種代碼＋市場 for the search page.
 *
 * All three feeds (蔬果 / 漁產 / 畜產) go through the same window + aggregation so
 * they answer a date query the same way: quotes keep their real 交易日期, only the
 * requested window is considered, and each series collapses to its latest priced
 * day in that window (falling back to the newest day in the look-back when the
 * window is closed) with a 漲跌幅 against its own previous priced day.
 */
export async function fetchSearchRecords(
  options: SearchQueryOptions,
): Promise<SearchRecordsResult> {
  const endDate = options.endDate ?? options.date ?? todayISO();
  const startDate = options.startDate ?? endDate;
  // Look back 7 days to find the real previous trading day (handles holidays/weekends)
  const previousDate = subtractDays(startDate, 7);
  const window: SearchWindow = {
    startDate,
    endDate,
    lookbackStart: previousDate,
  };

  const matchesCrop = (record: { cropName: string }) =>
    !options.cropName || record.cropName.includes(options.cropName);
  const matchesMarket = (record: { marketName: string }) =>
    !options.market ||
    options.market === ALL_MARKET_SENTINEL ||
    record.marketName === options.market;

  if (options.marketType === "meat") {
    try {
      const localFile = path.join(
        process.cwd(),
        "public",
        "data",
        "latest-livestock.json",
      );
      const fileContent = await fs.promises.readFile(localFile, "utf-8");
      const parsed = JSON.parse(fileContent);
      const tables: LivestockLocalData = parsed.data || {};

      const quotes = buildLivestockQuotes(tables).filter(
        (quote) => matchesCrop(quote) && matchesMarket(quote),
      );
      return { records: aggregateSearchRecords(quotes, window) };
    } catch {
      return { records: [], error: "查無資料" };
    }
  }

  if (options.marketType === "seafood") {
    try {
      const rows = await fetchLatestSeafoodData();
      // 漁產 uses short names (台北); accept 台北一 / 臺北市 style picks too.
      const matchesSeafoodMarket = (record: { marketName: string }) =>
        !options.market ||
        options.market === ALL_MARKET_SENTINEL ||
        marketsMatch(record.marketName, options.market);
      const quotes = buildSeafoodQuotes(rows).filter(
        (quote) => matchesCrop(quote) && matchesSeafoodMarket(quote),
      );
      return { records: aggregateSearchRecords(quotes, window) };
    } catch {
      return { records: [], error: "查無資料" };
    }
  }

  const singleMarket =
    !options.region &&
    Boolean(options.market) &&
    options.market !== ALL_MARKET_SENTINEL;

  // Make a single bulk request instead of N+1 requests
  const bulkRes = await fetchSearchBulkRecords({
    cropName: options.cropName,
    market: options.region ? undefined : options.market,
    startDate: previousDate,
    endDate: endDate,
    marketType: options.marketType,
  });

  if (bulkRes.error) {
    return { records: [], error: bulkRes.error };
  }

  const quotes = options.region
    ? bulkRes.records.filter(
        (record) => resolveMarketRegion(record.marketName) === options.region,
      )
    : bulkRes.records;

  if (quotes.length === 0) {
    return { records: [] };
  }

  if (options.groupByCrop && !singleMarket) {
    const scopeLabel = options.region ? `${options.region}均價` : "全國均價";
    return { records: aggregateSearchRecordsByCrop(quotes, window, scopeLabel) };
  }

  return { records: aggregateSearchRecords(quotes, window) };
}

function aggregateMarketByDate(
  records: NormalizedPriceRecord[],
): Map<string, MarketDailyAggregate> {
  const grouped = new Map<string, MarketDailyAggregate>();

  for (const record of records) {
    if (!record.date) continue;

    const current = grouped.get(record.date) ?? {
      priceSum: 0,
      priceCount: 0,
      volumeSum: 0,
      recordCount: 0,
    };

    if (record.avgPrice > 0) {
      current.priceSum += record.avgPrice;
      current.priceCount += 1;
    }

    current.volumeSum += record.transWeight;
    current.recordCount += 1;
    grouped.set(record.date, current);
  }

  return grouped;
}

export async function fetchMarketOverviewTrend(
  market: string,
  days: number,
  endDate: string = todayISO(),
  /** Veg | Fruit — when set, only that crop type is aggregated into the market average. */
  marketType?: string,
): Promise<MarketOverviewTrendResult> {
  const normalizedDays = Math.min(Math.max(Math.floor(days), 1), 30);
  const typeKey = marketType || "all";

  const cachedFn = unstable_cache(
    async (): Promise<{ points: MarketOverviewTrendPoint[] }> => {
      const startDate = subtractDays(endDate, Math.max(normalizedDays - 1, 0));
      const bulkRes = await fetchMarketWindowRecords(
        market,
        startDate,
        endDate,
        marketType,
      );

      if (bulkRes.error) {
        throw new Error(bulkRes.error);
      }

      if (bulkRes.records.length === 0) {
        return { points: [] };
      }

      const grouped = aggregateMarketByDate(bulkRes.records);

      const valuesByDate = new Map<string, MarketOverviewTrendValue>();
      for (const date of dateRange(startDate, endDate)) {
        const current = grouped.get(date);
        if (!current || current.recordCount === 0) {
          continue;
        }

        valuesByDate.set(date, {
          avgPrice:
            current.priceCount > 0
              ? Math.round((current.priceSum / current.priceCount) * 10) / 10
              : null,
          volume: Math.round(current.volumeSum),
        });
      }

      const points = buildMarketOverviewTrendPoints(
        dateRange(startDate, endDate),
        valuesByDate,
        dateLabel,
      );

      return { points };
    },
    [
      "moa-market-overview-trend-v3",
      market,
      String(normalizedDays),
      endDate,
      typeKey,
    ],
    // 1h, not 2min: the homepage ISR shell reads this, and Next caps a page's
    // revalidate at its shortest data-cache TTL, so 120 forced `/` to regenerate
    // every 2 minutes for prices that change a few times a day.
    { revalidate: 3600 },
  );

  try {
    const res = await cachedFn();
    if (res.points.length === 0) {
      return { points: [], error: "查無市場趨勢資料" };
    }
    return { points: res.points };
  } catch (error) {
    return {
      points: [],
      error: error instanceof Error ? error.message : "Unknown MOA fetch error",
    };
  }
}




// Livestock feed implementations live in livestockFeed.ts (re-exported at bottom).


function rankSeasonalCrops(
  records: ReadonlyArray<{ cropName: string; transWeight: number }>,
): SeasonalItem[] {
  const volumeMap = new Map<string, number>();
  for (const record of records) {
    if (!record.cropName || record.transWeight <= 0) continue;
    volumeMap.set(
      record.cropName,
      (volumeMap.get(record.cropName) ?? 0) + record.transWeight,
    );
  }

  return [...volumeMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([cropName]) => {
      const desc = CROP_DESCRIPTIONS[cropName];
      return {
        cropName,
        emoji: getCropEmoji(cropName),
        category: getProduceCategory(cropName),
        reason: desc?.reason ?? "近期交易量排行",
        note: desc?.note ?? `${cropName}近期交易活躍，可留意行情動態。`,
      };
    });
}

// Returns the top-3 crops by total trading volume over the last 7 days.
// Prefers the local/memoized OpenData snapshot (avoids hitting MOA live API on
// /seasonal and /healthy-basket) and falls back to MOA v1 (5-page cap) only when
// local data is unavailable.
export async function fetchSeasonalCrops(): Promise<{
  crops: SeasonalItem[];
  error?: string;
}> {
  const dateKey = todayISO();

  const cachedFn = unstable_cache(
    async (): Promise<{ crops: SeasonalItem[] }> => {
      const endDate = dateKey;
      const startDate = subtractDays(endDate, 7);

      try {
        const recent = await fetchRecentOpenData();
        const produceOnly = recent.filter(
          (r) => r._typeCode !== CROP_TYPE_FLOWER,
        );
        const inWindow = produceOnly.filter(
          (r) => r.date >= startDate && r.date <= endDate,
        );
        const source = inWindow.length > 0 ? inWindow : produceOnly;
        const localCrops = rankSeasonalCrops(source);
        if (localCrops.length > 0) return { crops: localCrops };
      } catch {
        // Fall through to live MOA v1 API.
      }

      const params = new URLSearchParams({
        Start_time: isoToROC(startDate),
        End_time: isoToROC(endDate),
      });

      let rawRecords: MOARawRecord[];
      try {
        rawRecords = await fetchMOARecords(params, 5);
      } catch (error) {
        throw new Error(
          error instanceof Error ? error.message : "MOA fetch error",
        );
      }

      if (rawRecords.length === 0) return { crops: [] };
      return { crops: rankSeasonalCrops(rawRecords.map(parseRecord)) };
    },
    ["moa-seasonal-crops-v3", dateKey],
    { revalidate: 1800 },
  );

  try {
    return await cachedFn();
  } catch (error) {
    return {
      crops: [],
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

// Re-export feed modules for stable import paths (@/lib/server/moa).
export {
  fetchLatestSeafoodData,
  fetchSeafoodMarketDailySummaries,
  fetchSeafoodMarketOverview,
  fetchSeafoodMarketTrend,
  type SeafoodMarketDaySummary,
  type SeafoodRawRecord,
} from "@/lib/server/seafoodFeed";
export {
  fetchLivestockPrices,
  fetchLivestockPorkTrend,
  type LivestockLocalData,
} from "@/lib/server/livestockFeed";
