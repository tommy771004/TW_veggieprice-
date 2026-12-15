import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as marketSnapshot from '../marketSnapshot.ts'
import { loadTsModule } from './testModuleLoader.ts'
import type { MarketOverview, RestDaysInfo } from '../assistantCore.ts'

// The page data loaders behind the assistant, with the feeds and files faked.

type RestRow = { marketName: string; date: string; note?: string }

interface Fakes {
  liveSeasonal?: string[]
  guide?: string[]
  snapshot?: marketSnapshot.MarketSnapshot | null
  restRows?: RestRow[]
  restError?: string
}

const TODAY = '2026-12-15'

function context(fakes: Fakes = {}) {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const mod = loadTsModule<{
    loadSeasonalCropNames: () => Promise<string[]>
    loadMarketOverview: (market: string) => Promise<MarketOverview | null>
    loadRestDays: (market: string) => Promise<RestDaysInfo>
  }>(new URL('./assistantContext.ts', import.meta.url), {
    '@/lib/marketSnapshot': marketSnapshot,
    '@/lib/produce': { getSeasonalGuide: () => (fakes.guide ?? ['高麗菜']).map((cropName) => ({ cropName })) },
    '@/lib/server/fetchBudget': { withFetchBudget: (promise: Promise<unknown>) => promise },
    '@/lib/server/dateUtils': {
      todayISO: () => TODAY,
      subtractDays: (iso: string, days: number) => {
        const d = new Date(`${iso}T00:00:00Z`)
        d.setUTCDate(d.getUTCDate() - days)
        return d.toISOString().slice(0, 10)
      },
    },
    '@/lib/server/marketSnapshot': {
      loadMarketSnapshot: async (market: string) => {
        calls.push({ kind: 'snapshot', args: [market] })
        return fakes.snapshot ?? null
      },
    },
    '@/lib/server/moa': {
      fetchSeasonalCrops: async () => ({ crops: (fakes.liveSeasonal ?? []).map((cropName) => ({ cropName })) }),
      fetchMarketRestDays: async (...args: unknown[]) => {
        calls.push({ kind: 'restDays', args })
        return fakes.restError ? { items: [], error: fakes.restError } : { items: fakes.restRows ?? [] }
      },
    },
  })
  return { ...mod, calls }
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value))

describe('assistant page data', () => {
  it('uses the live 當季 list, and the month guide when the feed has none', async () => {
    assert.deepEqual(plain(await context({ liveSeasonal: ['甘藍', '甘藍', ' 蘿蔔 '] }).loadSeasonalCropNames()), ['甘藍', '蘿蔔'])
    assert.deepEqual(plain(await context({ guide: ['高麗菜', '白蘿蔔'] }).loadSeasonalCropNames()), ['高麗菜', '白蘿蔔'])
  })

  it('sums up a market day: movers and cheapest skip thin trades, busiest comes first', async () => {
    const snapshot: marketSnapshot.MarketSnapshot = {
      date: '2026-12-14',
      prevDate: '2026-12-13',
      totalVolume: 0,
      items: [
        { name: '甘藍', avgPrice: 28.4, volume: 50000, changePct: 12.5 },
        { name: '胡瓜', avgPrice: 33.6, volume: 8000, changePct: -9.4 },
        { name: '蘿蔔', avgPrice: 15.2, volume: 6000, changePct: null },
        { name: '芫荽', avgPrice: 9, volume: 20, changePct: 80 },
      ],
    }
    const app = context({ snapshot })
    const overview = plain(await app.loadMarketOverview('台北一'))
    assert.deepEqual(app.calls, [{ kind: 'snapshot', args: ['台北一'] }])
    assert.equal(overview?.date, '2026-12-14')
    assert.deepEqual(overview?.up.map((i) => i.crop), ['甘藍'])
    assert.deepEqual(overview?.down.map((i) => i.crop), ['胡瓜'])
    assert.deepEqual(overview?.cheapest.map((i) => i.crop), ['蘿蔔', '甘藍', '胡瓜'])
    assert.equal(overview?.busiest[0].crop, '甘藍')
  })

  it('has no overview for a market with no recent trades', async () => {
    assert.equal(await context({ snapshot: null }).loadMarketOverview('台東市'), null)
  })

  it('lists the next two weeks of rest days once per date, notes cleaned', async () => {
    const app = context({
      restRows: [
        { marketName: '台北一', date: '2026-12-21', note: '蔬果' },
        { marketName: '台北', date: '2026-12-21', note: '漁產' },
        { marketName: '台北一', date: '2026-12-16', note: '<b>"蔬果"</b>' },
        { marketName: '台北一', date: '2026-12-10' },
      ],
    })
    const info = plain(await app.loadRestDays('台北一'))
    assert.deepEqual(app.calls, [{ kind: 'restDays', args: ['台北一', '2026-12-15', '2026-12-29'] }])
    assert.deepEqual(info, {
      market: '台北一',
      from: '2026-12-15',
      to: '2026-12-29',
      days: [
        { date: '2026-12-16', note: 'b蔬果/b' },
        { date: '2026-12-21', note: '蔬果、漁產' },
      ],
    })
  })

  it('marks the rest days as unreadable when the feed fails', async () => {
    const info = await context({ restError: 'HTTP 500' }).loadRestDays('台北一')
    assert.equal(info.lookupFailed, true)
    assert.equal(info.days.length, 0)
  })
})
