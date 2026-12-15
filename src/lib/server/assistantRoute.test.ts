import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as net from 'node:net'
import { MAX_MESSAGE_LENGTH, SCOPE_REPLY, WATCHLIST_EMPTY_REPLY } from '../assistantCore.ts'
import * as assistantCore from '../assistantCore.ts'
import * as quotaCore from './assistantQuotaCore.ts'
import { DAILY_IP_LIMIT, DAILY_QUESTION_LIMIT, QUOTA_COOKIE_NAME, QUOTA_EXHAUSTED_MESSAGE, signVisitorId, newVisitorId } from './assistantQuotaCore.ts'
import { loadTsModule, silentLogger } from './testModuleLoader.ts'
import { createWriteRequestGuard } from './writeRequest.ts'

// /api/assistant end to end with the database, model and data faked:
// the real route, quota and per-minute guard run; nothing leaves the process.

const SECRET = 'test-quota-secret'

/** An in-memory stand-in for the assistant_usage table and the two queries the quota runs. */
function fakeUsageTable(options: { failOn?: (sql: string, call: number) => boolean } = {}) {
  const rows = new Map<string, number>()
  let calls = 0
  const sql = async (strings: TemplateStringsArray, ...params: unknown[]) => {
    calls++
    const text = strings.join('?')
    if (options.failOn?.(text, calls)) throw new Error('test database error')
    const [key, day] = params as [string, string]
    const id = `${key}|${day}`
    if (/INSERT INTO assistant_usage/.test(text)) {
      const limit = Number(params[2])
      const count = rows.get(id)
      if (count === undefined) { rows.set(id, 1); return [{ count: 1 }] }
      if (count < limit) { rows.set(id, count + 1); return [{ count: count + 1 }] }
      return []
    }
    if (/UPDATE assistant_usage SET count = count - 1/.test(text)) {
      const count = rows.get(id)
      if (count !== undefined && count > 0) rows.set(id, count - 1)
      return []
    }
    throw new Error(`unexpected query: ${text}`)
  }
  return { sql, rows, total: () => [...rows.values()].reduce((a, b) => a + b, 0) }
}

/** Just enough of next/server for the route: cookies in, JSON and Set-Cookie out. */
class FakeNextResponse extends Response {
  static json(body: unknown, init: ResponseInit = {}) {
    const headers = new Headers(init.headers)
    headers.set('content-type', 'application/json')
    return new FakeNextResponse(JSON.stringify(body), { ...init, headers })
  }
  cookies = {
    set: (name: string, value: string, o: { httpOnly?: boolean; path?: string; maxAge?: number; sameSite?: string }) => {
      this.headers.append('set-cookie', [`${name}=${value}`, o.path && `Path=${o.path}`, o.maxAge && `Max-Age=${o.maxAge}`, o.httpOnly && 'HttpOnly', o.sameSite && `SameSite=${o.sameSite}`].filter(Boolean).join('; '))
    },
  }
}

function withCookies(req: Request) {
  return Object.assign(req, {
    cookies: {
      get: (name: string) => {
        const match = (req.headers.get('cookie') ?? '').split(/;\s*/).find((c) => c.startsWith(`${name}=`))
        return match ? { name, value: match.slice(name.length + 1) } : undefined
      },
    },
  })
}

interface Setup {
  secret?: string
  db?: ReturnType<typeof fakeUsageTable> | null
  answer?: () => Promise<assistantCore.AssistantReply>
  onVercel?: boolean
}

function app(setup: Setup = {}) {
  const db = setup.db === undefined ? fakeUsageTable() : setup.db
  const env = { ASSISTANT_QUOTA_SECRET: setup.secret === undefined ? SECRET : setup.secret, VERCEL: setup.onVercel === false ? '' : '1', NODE_ENV: 'test' }
  const process = { env }
  let clock = Date.UTC(2026, 11, 11, 2, 0, 0) // 10:00 in Taipei
  let answers = 0
  const quota = loadTsModule(new URL('./assistantQuota.ts', import.meta.url), {
    'node:net': net,
    'next/server': {},
    '@/lib/server/db': { getSql: () => db?.sql ?? null },
    '@/lib/server/logger': silentLogger(),
    '@/lib/server/assistantQuotaCore': quotaCore,
  }, { process })
  const route = loadTsModule<{ POST: (req: Request) => Promise<Response> }>(new URL('../../app/api/assistant/route.ts', import.meta.url), {
    'next/server': { NextResponse: FakeNextResponse },
    '@/lib/assistantCore': assistantCore,
    '@/lib/server/assistant': {
      answerPriceQuestion: async () => {
        answers++
        return setup.answer ? setup.answer() : { text: '高麗菜 27 元/公斤', sources: [] }
      },
    },
    '@/lib/server/assistantQuota': quota,
    '@/lib/server/assistantQuotaCore': quotaCore,
    '@/lib/server/logger': silentLogger(),
    '@/lib/server/writeRequest': {
      // Each request is a minute apart unless a test says otherwise, so only the
      // per-minute test meets the per-minute limit.
      createWriteRequestGuard: (options: Parameters<typeof createWriteRequestGuard>[0]) =>
        createWriteRequestGuard({ ...options, trustVercelProxy: false, now: () => clock }),
    },
  }, { process })

  async function ask(message: string, opts: { cookie?: string; ip?: string; origin?: string; body?: unknown; sameMinute?: boolean } = {}) {
    if (!opts.sameMinute) clock += 61_000
    const headers: Record<string, string> = { 'content-type': 'application/json', origin: opts.origin ?? 'https://example.test' }
    if (opts.cookie) headers.cookie = `${QUOTA_COOKIE_NAME}=${opts.cookie}`
    if (opts.ip) headers['x-forwarded-for'] = opts.ip
    const res = await route.POST(withCookies(new Request('https://example.test/api/assistant', {
      method: 'POST', headers, body: JSON.stringify(opts.body ?? { message, history: [], view: { page: 'home' } }),
    })))
    const setCookie = res.headers.get('set-cookie') ?? ''
    const issued = setCookie.match(new RegExp(`${QUOTA_COOKIE_NAME}=([^;]+)`))?.[1]
    return { status: res.status, json: await res.json() as Record<string, unknown>, setCookie, issued, retryAfter: res.headers.get('retry-after') }
  }
  return { ask, db, answers: () => answers }
}

describe('assistant daily quota through /api/assistant', () => {
  it('allows 10 questions a day, counts down, then refuses the 11th until Taiwan midnight', async () => {
    const a = app()
    const first = await a.ask('高麗菜多少錢', { ip: '192.0.2.1' })
    assert.equal(first.status, 200)
    assert.equal(first.json.remaining, DAILY_QUESTION_LIMIT - 1)
    const cookie = first.issued!
    for (let i = 2; i <= DAILY_QUESTION_LIMIT; i++) {
      const r = await a.ask('高麗菜多少錢', { cookie, ip: '192.0.2.1' })
      assert.equal(r.status, 200)
      assert.equal(r.json.remaining, DAILY_QUESTION_LIMIT - i)
    }
    const over = await a.ask('高麗菜多少錢', { cookie, ip: '192.0.2.1' })
    assert.equal(over.status, 429)
    assert.equal(over.json.error, QUOTA_EXHAUSTED_MESSAGE)
    assert.equal(over.json.remaining, 0)
    assert.ok(Number(over.retryAfter) > 0 && Number(over.retryAfter) <= 24 * 3600)
    assert.equal(a.answers(), DAILY_QUESTION_LIMIT)
  })

  it('issues an httpOnly visitor cookie scoped to the assistant API', async () => {
    const r = await app().ask('高麗菜多少錢')
    assert.match(r.setCookie, /HttpOnly/)
    assert.match(r.setCookie, /Path=\/api\/assistant/)
    assert.ok(r.issued && quotaCore.verifyVisitorCookie(r.issued, SECRET))
  })

  it('does not issue a new cookie to a visitor who already has a valid one', async () => {
    const a = app()
    const cookie = (await a.ask('高麗菜多少錢')).issued!
    assert.equal((await a.ask('高麗菜多少錢', { cookie })).issued, undefined)
  })

  it('treats a tampered or foreign cookie as a new visitor and issues a fresh one', async () => {
    const a = app()
    const forged = `${newVisitorId()}.${'A'.repeat(43)}`
    const foreign = signVisitorId(newVisitorId(), 'some-other-secret')
    for (const cookie of [forged, foreign, 'garbage', `${forged}.x`]) {
      const r = await a.ask('高麗菜多少錢', { cookie })
      assert.equal(r.status, 200)
      assert.ok(r.issued && r.issued !== cookie)
    }
  })

  it('does not use a question on a greeting that needs no data or model', async () => {
    const a = app({ answer: async () => ({ text: SCOPE_REPLY }) })
    const first = await a.ask('高麗菜多少錢')
    const cookie = first.issued!
    const greeting = await a.ask('你好', { cookie })
    assert.equal(greeting.status, 200)
    assert.equal(greeting.json.text, SCOPE_REPLY)
    assert.equal(a.db!.total(), 1)
  })

  it('does not use a question when asked about an empty watchlist', async () => {
    const a = app({ answer: async () => ({ text: SCOPE_REPLY }) })
    const first = await a.ask('高麗菜多少錢')
    const cookie = first.issued!
    const r = await a.ask('', { cookie, body: { message: '我關注的今天哪個漲最多', history: [], view: { page: 'watchlist' }, watchlist: [] } })
    assert.equal(r.status, 200)
    assert.equal(r.json.text, WATCHLIST_EMPTY_REPLY)
    assert.equal(a.db!.total(), 1)
  })

  it('does not use a question on an invalid or cross-site request', async () => {
    const a = app()
    assert.equal((await a.ask('', { body: { message: '' } })).status, 400)
    assert.equal((await a.ask('x'.repeat(MAX_MESSAGE_LENGTH + 1))).status, 400)
    assert.equal((await a.ask('高麗菜多少錢', { origin: 'https://evil.test' })).status, 403)
    assert.equal(a.db!.total(), 0)
    assert.equal(a.answers(), 0)
  })

  it('caps one IP at 30 a day across visitors and gives the refused visitor its question back', async () => {
    const a = app()
    const ip = '198.51.100.7'
    for (let v = 0; v < DAILY_IP_LIMIT / DAILY_QUESTION_LIMIT; v++) {
      const cookie = (await a.ask('高麗菜多少錢', { ip })).issued!
      for (let i = 1; i < DAILY_QUESTION_LIMIT; i++) assert.equal((await a.ask('高麗菜多少錢', { cookie, ip })).status, 200)
    }
    const newcomer = await a.ask('高麗菜多少錢', { ip })
    assert.equal(newcomer.status, 429)
    assert.match(String(newcomer.json.error), /網路/)
    // Same visitor from another network still has all 10.
    const elsewhere = await a.ask('高麗菜多少錢', { cookie: newcomer.issued, ip: '203.0.113.9' })
    assert.equal(elsewhere.status, 200)
    assert.equal(elsewhere.json.remaining, DAILY_QUESTION_LIMIT - 1)
  })

  it('reports the smaller of the visitor and IP allowance as remaining', async () => {
    const a = app()
    const ip = '198.51.100.8'
    // Others on the same network have used 25 of the IP's 30.
    for (let v = 0; v < 3; v++) {
      const cookie = (await a.ask('高麗菜多少錢', { ip })).issued!
      const uses = v < 2 ? DAILY_QUESTION_LIMIT : 5
      for (let i = 1; i < uses; i++) await a.ask('高麗菜多少錢', { cookie, ip })
    }
    const me = await a.ask('高麗菜多少錢', { ip })
    assert.equal(me.status, 200)
    assert.equal(me.json.remaining, DAILY_IP_LIMIT - 26)
  })

  it('gives the question back when the answer fails', async () => {
    const a = app({ answer: async () => { throw new Error('boom') } })
    const r = await a.ask('高麗菜多少錢', { ip: '192.0.2.10' })
    assert.equal(r.status, 500)
    assert.equal(a.db!.total(), 0)
  })

  it('still answers without a daily limit when the database or the secret is missing', async () => {
    for (const setup of [{ db: null }, { secret: '' }] as Setup[]) {
      const a = app(setup)
      for (let i = 0; i < DAILY_QUESTION_LIMIT + 2; i++) {
        const r = await a.ask('高麗菜多少錢')
        assert.equal(r.status, 200)
        assert.equal(r.json.remaining, undefined)
        assert.equal(r.issued, undefined)
      }
    }
  })

  it('still answers when the database errors, without charging the visitor', async () => {
    const down = app({ db: fakeUsageTable({ failOn: () => true }) })
    assert.equal((await down.ask('高麗菜多少錢', { ip: '192.0.2.20' })).status, 200)
    // Visitor counted, then the IP step fails: the visitor's question is given back.
    let inserts = 0
    const halfway = app({ db: fakeUsageTable({ failOn: (text) => /INSERT/.test(text) && inserts++ === 1 }) })
    assert.equal((await halfway.ask('高麗菜多少錢', { ip: '192.0.2.21' })).status, 200)
    assert.equal(halfway.db!.total(), 0)
  })

  it('only trusts the forwarded IP on Vercel', async () => {
    const a = app({ onVercel: false })
    for (let v = 0; v < 4; v++) {
      const cookie = (await a.ask('高麗菜多少錢', { ip: '192.0.2.30' })).issued!
      for (let i = 1; i < DAILY_QUESTION_LIMIT; i++) await a.ask('高麗菜多少錢', { cookie, ip: '192.0.2.30' })
    }
    // 40 questions from one "IP": without Vercel the header is ignored, so no IP cap applies.
    assert.equal(a.answers(), 40)
  })

  it('keeps the per-minute limit of 8 and does not charge the daily quota past it', async () => {
    const a = app()
    const cookie = (await a.ask('高麗菜多少錢')).issued!
    for (let i = 0; i < 7; i++) assert.equal((await a.ask('高麗菜多少錢', { cookie, sameMinute: true })).status, 200)
    const ninth = await a.ask('高麗菜多少錢', { cookie, sameMinute: true })
    assert.equal(ninth.status, 429)
    assert.notEqual(ninth.json.error, QUOTA_EXHAUSTED_MESSAGE)
    assert.equal(a.db!.total(), 8)
  })
})

describe('assistant daily quota at Taiwan midnight', () => {
  it('refuses at 23:59:59 and allows again at 00:00:00 Taiwan time', async () => {
    const db = fakeUsageTable()
    const quota = loadTsModule<{ takeAssistantQuestion: (req: unknown, now?: number) => Promise<Record<string, unknown>> }>(
      new URL('./assistantQuota.ts', import.meta.url), {
        'node:net': net,
        'next/server': {},
        '@/lib/server/db': { getSql: () => db.sql },
        '@/lib/server/logger': silentLogger(),
        '@/lib/server/assistantQuotaCore': quotaCore,
      }, { process: { env: { ASSISTANT_QUOTA_SECRET: SECRET } } })
    const cookie = signVisitorId(newVisitorId(), SECRET)
    const req = { headers: new Headers(), cookies: { get: () => ({ value: cookie }) } }
    const lastSecond = Date.UTC(2026, 11, 11, 15, 59, 59) // 23:59:59 on 12-11 in Taipei
    for (let i = 0; i < DAILY_QUESTION_LIMIT; i++) assert.equal((await quota.takeAssistantQuestion(req, lastSecond)).allowed, true)
    const refused = await quota.takeAssistantQuestion(req, lastSecond)
    assert.equal(refused.allowed, false)
    assert.equal(refused.retryAfter, 1)
    const midnight = await quota.takeAssistantQuestion(req, lastSecond + 1000)
    assert.equal(midnight.allowed, true)
    assert.equal(midnight.remaining, DAILY_QUESTION_LIMIT - 1)
  })
})
