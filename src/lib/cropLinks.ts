/** Links into a crop's 農時價 page, shared by the price assistant and the page itself. */

/** Id of the price chart section on a crop's page, so a link can jump to it. */
export const PRICE_TREND_ANCHOR = 'price-trend'

/** Link to a crop's 農時價 page, or straight to its price chart when `trend` is set. */
export function cropPageHref(crop: string, trend = false): string | undefined {
  const name = crop.trim()
  if (!name) return undefined
  return `/produce/${encodeURIComponent(name)}${trend ? `#${PRICE_TREND_ANCHOR}` : ''}`
}
