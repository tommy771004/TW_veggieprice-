import { NextRequest, NextResponse } from 'next/server'
import { localReply, sanitizeAssistantRequest } from '@/lib/assistantCore'
import { answerPriceQuestion } from '@/lib/server/assistant'
import { IP_QUOTA_EXHAUSTED_MESSAGE, takeAssistantQuestion, type QuotaDecision } from '@/lib/server/assistantQuota'
import {
  QUOTA_COOKIE_MAX_AGE,
  QUOTA_COOKIE_NAME,
  QUOTA_EXHAUSTED_MESSAGE,
} from '@/lib/server/assistantQuotaCore'
import { makeLogger } from '@/lib/server/logger'
import { createWriteRequestGuard } from '@/lib/server/writeRequest'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Data lookups plus a model call with a 20 s budget.
export const maxDuration = 30

const log = makeLogger('api/assistant')
// Each question can cost a model call: same-origin only, small bodies, a few per minute.
// The daily limit (10 per visitor, 30 per IP) is on top of this; see assistantQuota.ts.
const readWriteRequest = createWriteRequestGuard({ maxBytes: 16 * 1024, limit: 8 })
const NO_STORE = { 'Cache-Control': 'no-store' }

function withVisitorCookie(response: NextResponse, quota: QuotaDecision): NextResponse {
  if (quota.enforced && quota.cookie) {
    response.cookies.set(QUOTA_COOKIE_NAME, quota.cookie, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/api/assistant',
      maxAge: QUOTA_COOKIE_MAX_AGE,
    })
  }
  return response
}

export async function POST(req: NextRequest) {
  const result = await readWriteRequest(req)
  if (result.response) return result.response

  const request = sanitizeAssistantRequest(result.body)
  if ('error' in request) {
    return NextResponse.json({ error: request.error }, { status: 400, headers: NO_STORE })
  }

  // Greetings and plainly off-topic questions cost nothing, so they do not use up a question.
  const quick = localReply(request.message, request.watchlist)
  if (quick) return NextResponse.json(quick, { headers: NO_STORE })

  const quota = await takeAssistantQuestion(req)
  if (quota.enforced && !quota.allowed) {
    return withVisitorCookie(
      NextResponse.json(
        { error: quota.reason === 'ip' ? IP_QUOTA_EXHAUSTED_MESSAGE : QUOTA_EXHAUSTED_MESSAGE, remaining: 0 },
        { status: 429, headers: { ...NO_STORE, 'Retry-After': String(quota.retryAfter) } },
      ),
      quota,
    )
  }
  const remaining = quota.enforced ? { remaining: quota.remaining } : {}

  try {
    // OPENROUTER_API_KEY is optional: without it the assistant answers from price data only.
    const reply = await answerPriceQuestion(request, process.env.OPENROUTER_API_KEY || undefined)
    return withVisitorCookie(NextResponse.json({ ...reply, ...remaining }, { headers: NO_STORE }), quota)
  } catch (error) {
    log.error('assistant failed', { reason: error instanceof Error ? error.message : String(error) })
    // A failed answer should not use up one of today's questions.
    if (quota.enforced) await quota.refund()
    return withVisitorCookie(
      NextResponse.json({ error: '助理暫時無法回答，請稍後再試。' }, { status: 500, headers: NO_STORE }),
      quota,
    )
  }
}
