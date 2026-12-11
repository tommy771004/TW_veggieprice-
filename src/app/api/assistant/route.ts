import { NextRequest, NextResponse } from 'next/server'
import { sanitizeAssistantRequest } from '@/lib/assistantCore'
import { answerPriceQuestion } from '@/lib/server/assistant'
import { makeLogger } from '@/lib/server/logger'
import { createWriteRequestGuard } from '@/lib/server/writeRequest'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Data lookups plus a model call with a 20 s budget.
export const maxDuration = 30

const log = makeLogger('api/assistant')
// Each question can cost a model call: same-origin only, small bodies, a few per minute.
const readWriteRequest = createWriteRequestGuard({ maxBytes: 16 * 1024, limit: 8 })

export async function POST(req: NextRequest) {
  const result = await readWriteRequest(req)
  if (result.response) return result.response

  const request = sanitizeAssistantRequest(result.body)
  if ('error' in request) {
    return NextResponse.json({ error: request.error }, { status: 400, headers: { 'Cache-Control': 'no-store' } })
  }

  try {
    // OPENROUTER_API_KEY is optional: without it the assistant answers from price data only.
    const reply = await answerPriceQuestion(request, process.env.OPENROUTER_API_KEY || undefined)
    return NextResponse.json(reply, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    log.error('assistant failed', { reason: error instanceof Error ? error.message : String(error) })
    return NextResponse.json(
      { error: '助理暫時無法回答，請稍後再試。' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}
