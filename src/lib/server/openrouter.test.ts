import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { loadTsModule } from './testModuleLoader.ts'

// Model rotation scenarios with fetch faked: every test loads a fresh copy of
// the real openrouter.ts, so model health and preference start clean.

type Reply = { status: number; body?: unknown; text?: string } | 'hang'

function openrouter(script: (model: string, call: number, body: { reasoning: { effort: string } }) => Reply) {
  const calls: Array<{ model: string; effort: string }> = []
  const aborted: string[] = []
  const fetch = async (_url: string, init: { body: string; signal: AbortSignal }) => {
    const body = JSON.parse(init.body)
    calls.push({ model: body.model, effort: body.reasoning.effort })
    const reply = script(body.model, calls.length, body)
    if (reply === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted.push(body.model)
          reject(new Error('aborted'))
        })
      })
    }
    return new Response(reply.text ?? JSON.stringify(reply.body ?? {}), { status: reply.status })
  }
  const mod = loadTsModule<{
    FREE_MODELS: string[]
    fetchOpenRouterWithFallback: (key: string, prompt: string, timing?: Record<string, number>) => Promise<string>
  }>(new URL('./openrouter.ts', import.meta.url), { '@/lib/env': { SITE_URL: 'https://example.test' } }, {
    fetch,
    AbortController,
    Response,
    process: { env: {} },
  })
  return { ...mod, calls, aborted }
}

const answer = (text: string): Reply => ({ status: 200, body: { choices: [{ message: { content: text } }] } })

describe('OpenRouter model rotation', () => {
  it('moves past a rate-limited model and prefers the one that answered next time', async () => {
    const app = openrouter((_model, call) => (call === 1 ? { status: 429 } : answer('ok')))
    assert.equal(await app.fetchOpenRouterWithFallback('k', 'hi'), 'ok')
    const winner = app.calls[1].model
    assert.notEqual(app.calls[0].model, winner)
    assert.equal(await app.fetchOpenRouterWithFallback('k', 'hi'), 'ok')
    assert.equal(app.calls[2].model, winner)
  })

  it('stops at once on a bad API key', async () => {
    const app = openrouter(() => ({ status: 401, text: 'bad key' }))
    await assert.rejects(app.fetchOpenRouterWithFallback('k', 'hi'), /401/)
    assert.equal(app.calls.length, 1)
  })

  it('reports ALL_MODELS_RATE_LIMITED when every model is gone or rate limited', async () => {
    const app = openrouter((_m, call) => ({ status: call % 2 ? 404 : 429 }))
    await assert.rejects(app.fetchOpenRouterWithFallback('k', 'hi'), /ALL_MODELS_RATE_LIMITED/)
    assert.equal(app.calls.length, app.FREE_MODELS.length)
  })

  it('tries the next model after an empty answer or a server error', async () => {
    const app = openrouter((_m, call) => (call === 1 ? answer('   ') : call === 2 ? { status: 500 } : answer('third')))
    assert.equal(await app.fetchOpenRouterWithFallback('k', 'hi'), 'third')
  })

  it('skips a model that just failed on the next question', async () => {
    const app = openrouter((_m, call) => (call === 1 ? { status: 500 } : answer('ok')))
    await app.fetchOpenRouterWithFallback('k', 'hi')
    const failed = app.calls[0].model
    await app.fetchOpenRouterWithFallback('k', 'hi')
    assert.ok(!app.calls.slice(2).some((c) => c.model === failed))
  })

  it('retries once with low reasoning when a model cannot turn reasoning off', async () => {
    const app = openrouter((_m, call) => (call === 1 ? { status: 400, text: 'Reasoning is mandatory' } : answer('ok')))
    assert.equal(await app.fetchOpenRouterWithFallback('k', 'hi'), 'ok')
    assert.deepEqual(app.calls.map((c) => c.effort), ['none', 'low'])
    assert.equal(app.calls[0].model, app.calls[1].model)
  })

  it('gives up within the time budget and cancels the models still running', async () => {
    const app = openrouter(() => 'hang')
    const started = Date.now()
    await assert.rejects(
      app.fetchOpenRouterWithFallback('k', 'hi', { totalBudgetMs: 60, hedgeAfterMs: 20 }),
      /AI_TIME_BUDGET_EXCEEDED/,
    )
    assert.ok(Date.now() - started < 1000)
    assert.equal(app.calls.length, 2) // the first model plus one hedge, never more than two at once
    assert.equal(app.aborted.length, 2)
  })

  it('takes the first answer when a slow model and its hedge race', async () => {
    const app = openrouter((_m, call) => (call === 1 ? 'hang' : answer('hedge won')))
    assert.equal(await app.fetchOpenRouterWithFallback('k', 'hi', { hedgeAfterMs: 10, totalBudgetMs: 1000 }), 'hedge won')
    assert.equal(app.aborted.length, 1)
  })
})
