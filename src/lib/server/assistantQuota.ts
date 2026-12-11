import { isIP } from 'node:net'
import type { NextRequest } from 'next/server'
import { getSql } from '@/lib/server/db'
import { makeLogger } from '@/lib/server/logger'
import {
  DAILY_IP_LIMIT,
  DAILY_QUESTION_LIMIT,
  QUOTA_COOKIE_NAME,
  newVisitorId,
  secondsUntilTaipeiMidnight,
  signVisitorId,
  taipeiDayKey,
  usageKey,
  verifyVisitorCookie,
} from '@/lib/server/assistantQuotaCore'

const log = makeLogger('assistantQuota')

export const IP_QUOTA_EXHAUSTED_MESSAGE = '這個網路今天的提問次數已用完，明天再來。'

export type QuotaDecision =
  /** 沒設定資料庫或簽章金鑰，或資料庫出錯：不限每日次數，只剩每分鐘的保護。 */
  | { enforced: false }
  | { enforced: true; allowed: true; remaining: number; cookie?: string; refund: () => Promise<void> }
  | { enforced: true; allowed: false; reason: 'visitor' | 'ip'; retryAfter: number; cookie?: string }

let warnedDisabled = false

function clientIp(req: NextRequest): string | undefined {
  // 同 writeRequest：只有在 Vercel 上才相信 x-forwarded-for（Vercel 會在邊緣覆寫它）。
  if (process.env.VERCEL !== '1') return undefined
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0].trim()
  return ip && isIP(ip) ? ip : undefined
}

/**
 * 記一題並檢查今天的額度。已超過就不記，回傳 allowed: false。
 * 回答失敗時呼叫 refund() 把這題退回。
 */
export async function takeAssistantQuestion(req: NextRequest, nowMs = Date.now()): Promise<QuotaDecision> {
  const secret = process.env.ASSISTANT_QUOTA_SECRET
  const sql = getSql()
  if (!secret || !sql) {
    if (!warnedDisabled) {
      warnedDisabled = true
      log.warn('daily quota disabled', { hasSecret: Boolean(secret), hasDatabase: Boolean(sql) })
    }
    return { enforced: false }
  }

  const day = taipeiDayKey(nowMs)
  const existingId = verifyVisitorCookie(req.cookies.get(QUOTA_COOKIE_NAME)?.value, secret)
  const visitorId = existingId ?? newVisitorId()
  const cookie = existingId ? undefined : signVisitorId(visitorId, secret)
  const visitorKey = usageKey('visitor', visitorId, secret)
  const ip = clientIp(req)
  const ipKey = ip ? usageKey('ip', ip, secret) : undefined

  const take = async (key: string, limit: number): Promise<number | null> => {
    const rows = await sql`
      INSERT INTO assistant_usage (key_hash, day, count)
      VALUES (${key}, ${day}, 1)
      ON CONFLICT (key_hash, day) DO UPDATE
        SET count = assistant_usage.count + 1, updated_at = now()
        WHERE assistant_usage.count < ${limit}
      RETURNING count
    `
    return rows.length > 0 ? Number(rows[0].count) : null
  }
  const giveBack = async (key: string) => {
    await sql`
      UPDATE assistant_usage SET count = count - 1, updated_at = now()
      WHERE key_hash = ${key} AND day = ${day} AND count > 0
    `
  }

  let visitorCounted = false
  try {
    const used = await take(visitorKey, DAILY_QUESTION_LIMIT)
    if (used === null) {
      return { enforced: true, allowed: false, reason: 'visitor', retryAfter: secondsUntilTaipeiMidnight(nowMs), cookie }
    }
    visitorCounted = true
    const ipUsed = ipKey ? await take(ipKey, DAILY_IP_LIMIT) : undefined
    if (ipUsed === null) {
      await giveBack(visitorKey)
      return { enforced: true, allowed: false, reason: 'ip', retryAfter: secondsUntilTaipeiMidnight(nowMs), cookie }
    }
    // The visitor can ask until either allowance runs out, so show the smaller one.
    const remaining = Math.min(
      DAILY_QUESTION_LIMIT - used,
      ipUsed === undefined ? Infinity : DAILY_IP_LIMIT - ipUsed,
    )
    return {
      enforced: true,
      allowed: true,
      remaining: Math.max(0, remaining),
      cookie,
      refund: async () => {
        try {
          await giveBack(visitorKey)
          if (ipKey) await giveBack(ipKey)
        } catch (error) {
          log.warn('quota refund failed', { reason: error instanceof Error ? error.message : String(error) })
        }
      },
    }
  } catch (error) {
    // 資料表還沒建立或資料庫暫時不通時，不要讓助理整個壞掉。
    log.error('daily quota check failed', { reason: error instanceof Error ? error.message : String(error) })
    // The limit is off for this question, so it should not count against the visitor either.
    if (visitorCounted) await giveBack(visitorKey).catch(() => {})
    return { enforced: false }
  }
}
