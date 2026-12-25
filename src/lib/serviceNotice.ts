/**
 * Temporary site-wide notice (e.g. an upstream outage or its recovery), shown once per visitor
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
  /** Decorative mark shown above the title. */
  emoji: string
  title: string
  /** Short plain-language sections, read top to bottom. */
  sections: ReadonlyArray<{ heading: string; body: string }>
}

export const SERVICE_NOTICE_STORAGE_KEY = 'veggieprice_service_notice_dismissed'

export const ACTIVE_SERVICE_NOTICE: ServiceNotice | null = {
  id: '2026-12-moa-opendata-restored',
  startsAt: '2026-12-25T00:00:00+08:00',
  endsAt: '2026-12-31T23:59:59+08:00',
  emoji: '✅',
  title: '資料已經恢復正常更新',
  sections: [
    {
      heading: '現在的狀況',
      body: '農業部的「資料開放平台」已經恢復連線，本站行情照常每天更新。',
    },
    {
      heading: '先前停更的價格',
      body: '12 月 22 日到 24 日的行情已經補齊。若仍看到舊價格，重新整理頁面即可。',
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
