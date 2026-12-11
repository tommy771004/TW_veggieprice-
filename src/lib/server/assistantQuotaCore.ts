import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * 農時價助理的每日提問額度（純函式，不碰資料庫，方便單元測試）。
 *
 * 網站沒有登入，所以用兩層來近似「一個人」：
 * 1. 伺服器簽發的匿名 ID cookie（httpOnly、HMAC 簽章）：每個 ID 每天 10 題。
 * 2. 來源 IP：每個 IP 每天 30 題，擋住清 cookie 重來；同一個 IP 常是一家人或一間公司，所以放寬。
 * 資料庫只存 HMAC 後的雜湊，不存原始 ID 或 IP。日期以台灣時間（UTC+8）午夜換日。
 */

export const DAILY_QUESTION_LIMIT = 10
export const DAILY_IP_LIMIT = 30
export const QUOTA_COOKIE_NAME = 'vp_assistant_id'
export const QUOTA_COOKIE_MAX_AGE = 365 * 24 * 60 * 60
export const QUOTA_EXHAUSTED_MESSAGE = `今天的 ${DAILY_QUESTION_LIMIT} 次已用完，明天再來。`

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/

/** 台灣時間的日期字串，例如 2026-12-11。 */
export function taipeiDayKey(nowMs: number): string {
  return new Date(nowMs + TAIPEI_OFFSET_MS).toISOString().slice(0, 10)
}

/** 距離台灣時間下一個午夜還有幾秒（至少 1 秒）。 */
export function secondsUntilTaipeiMidnight(nowMs: number): number {
  const local = nowMs + TAIPEI_OFFSET_MS
  const nextMidnight = Math.floor(local / DAY_MS) * DAY_MS + DAY_MS
  return Math.max(1, Math.ceil((nextMidnight - local) / 1000))
}

export function newVisitorId(): string {
  return randomBytes(16).toString('base64url')
}

function sign(value: string, secret: string): string {
  return createHmac('sha256', secret).update(`visitor:${value}`).digest('base64url')
}

/** cookie 值：「ID.簽章」。 */
export function signVisitorId(id: string, secret: string): string {
  return `${id}.${sign(id, secret)}`
}

/** 驗證 cookie，成功回傳 ID；格式錯誤或簽章不符回傳 null。 */
export function verifyVisitorCookie(value: string | undefined, secret: string): string | null {
  if (!value) return null
  const [id, signature, ...rest] = value.split('.')
  if (rest.length > 0 || !id || !signature) return null
  if (!ID_PATTERN.test(id) || !SIGNATURE_PATTERN.test(signature)) return null
  const expected = Buffer.from(sign(id, secret))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null
  return id
}

/** 存進資料庫的鍵：HMAC 雜湊，看不出原本的 ID 或 IP。 */
export function usageKey(kind: 'visitor' | 'ip', value: string, secret: string): string {
  return createHmac('sha256', secret).update(`usage:${kind}:${value}`).digest('hex')
}
