/**
 * Temporary site-wide notice (e.g. an upstream outage), shown once per visitor
 * as a dialog by ServiceNoticeModal.
 *
 * Lifecycle:
 * - It is shown only between `startsAt` and `endsAt` (Taiwan time). After
 *   `endsAt` it disappears by itself, with no deploy needed.
 * - A visitor who closes it doesn't see it again. The dismissal is stored
 *   under one key together with the notice `id`, so a later notice with a new
 *   `id` is shown again and old dismissals don't pile up in storage.
 * - To take it down early (e.g. the source is back), set
 *   `ACTIVE_SERVICE_NOTICE` to `null`. For a new notice, change `id`.
 */
export type ServiceNotice = {
  /** Change it for every new notice, so earlier dismissals don't hide it. */
  id: string
  /** ISO 8601 with offset, e.g. 2026-12-22T00:00:00+08:00. */
  startsAt: string
  endsAt: string
  title: string
  /** Short plain-language sections, read top to bottom. */
  sections: ReadonlyArray<{ heading: string; body: string }>
}

export const SERVICE_NOTICE_STORAGE_KEY = 'veggieprice_service_notice_dismissed'

export const ACTIVE_SERVICE_NOTICE: ServiceNotice | null = {
  id: '2026-12-moa-opendata-outage',
  startsAt: '2026-12-22T00:00:00+08:00',
  endsAt: '2026-12-29T23:59:59+08:00',
  title: '最新行情暫停更新',
  sections: [
    {
      heading: '哪裡出了問題',
      body: '本站的價格來自農業部的「資料開放平台」。這個政府網站從 12 月 22 日起連不上，所以我們暫時拿不到新的行情。',
    },
    {
      heading: '對你的影響',
      body: '蔬菜、水果、肉品、漁產的價格停在 12 月 21 日以前，漲跌也是當時的數字，不是今天的。查詢、關注清單等功能都能照常使用。',
    },
    {
      heading: '接下來會怎樣',
      body: '我們每天會自動重試，平台恢復後新資料會自動補上，你不需要做任何事。',
    },
  ],
}

/** True while `now` is within the notice window (both ends included). */
export function isNoticeActive(notice: ServiceNotice | null, now: Date): notice is ServiceNotice {
  if (!notice) return false
  const start = Date.parse(notice.startsAt)
  const end = Date.parse(notice.endsAt)
  if (Number.isNaN(start) || Number.isNaN(end)) return false
  const t = now.getTime()
  return t >= start && t <= end
}

/** Whether the notice should be shown, given the dismissal stored on this device. */
export function shouldShowNotice(
  notice: ServiceNotice | null,
  now: Date,
  dismissedId: string | null,
): notice is ServiceNotice {
  return isNoticeActive(notice, now) && dismissedId !== notice.id
}
