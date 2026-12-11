/**
 * Motion for the 農時價 assistant panel: it grows out of the 問行情 button on
 * a spring, the way a SwiftUI sheet or popover does, and shrinks back into it
 * on close. Pure helpers here; the panel runs them with the Web Animations API.
 */

export interface SpringOptions {
  /** Seconds for one undamped oscillation (SwiftUI's `response`). */
  response: number
  /** 1 settles with no overshoot; below 1 overshoots a little (SwiftUI's `dampingFraction`). */
  dampingFraction: number
}

export interface RectLike {
  left: number
  top: number
  width: number
  height: number
}

/** Opening: a light bounce, about a 3% overshoot. */
export const OPEN_SPRING: SpringOptions = { response: 0.45, dampingFraction: 0.75 }
/** Closing: no bounce, quick. */
export const CLOSE_SPRING: SpringOptions = { response: 0.3, dampingFraction: 1 }

/** Browsers without CSS linear() easing get a close cubic-bezier instead. */
export const OPEN_FALLBACK_EASING = 'cubic-bezier(0.34, 1.3, 0.64, 1)'
export const CLOSE_FALLBACK_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)'

const SETTLE_EPSILON = 0.002
const MAX_SECONDS = 2

/** Position of a spring released from 0 toward 1, after `t` seconds. */
export function springPosition({ response, dampingFraction }: SpringOptions, t: number): number {
  const omega = (2 * Math.PI) / response
  const zeta = dampingFraction
  if (zeta >= 1) return 1 - (1 + omega * t) * Math.exp(-omega * t)
  const damped = omega * Math.sqrt(1 - zeta * zeta)
  return 1 - Math.exp(-zeta * omega * t) * (Math.cos(damped * t) + ((zeta * omega) / damped) * Math.sin(damped * t))
}

/** Seconds until the spring stays within SETTLE_EPSILON of its target. */
function settleSeconds(spring: SpringOptions): number {
  const omega = (2 * Math.PI) / spring.response
  const zeta = Math.min(spring.dampingFraction, 1)
  // Bound the motion by its envelope, so a zero crossing never ends it early.
  const envelope = (t: number) =>
    spring.dampingFraction >= 1 ? (1 + omega * t) * Math.exp(-omega * t) : Math.exp(-zeta * omega * t) / Math.sqrt(1 - zeta * zeta)
  let t = 0
  while (t < MAX_SECONDS && envelope(t) > SETTLE_EPSILON) t += 0.005
  return t
}

/**
 * The spring as a CSS easing: a linear() curve sampled evenly over its
 * duration. Use the returned duration with it, since the curve spans it.
 */
export function springEasing(spring: SpringOptions, samples = 60): { easing: string; durationMs: number; points: number[] } {
  const seconds = settleSeconds(spring)
  const points: number[] = []
  for (let i = 0; i <= samples; i++) {
    const value = i === samples ? 1 : springPosition(spring, (seconds * i) / samples)
    points.push(Math.round(value * 10000) / 10000)
  }
  points[0] = 0
  return { easing: `linear(${points.join(', ')})`, durationMs: Math.round(seconds * 1000), points }
}

/** transform-origin on the panel that puts the centre of the 問行情 button at the origin. */
export function transformOrigin(panel: RectLike, launcher: RectLike | null): string {
  if (!launcher) return 'bottom center'
  const x = launcher.left + launcher.width / 2 - panel.left
  const y = launcher.top + launcher.height / 2 - panel.top
  return `${Math.round(x)}px ${Math.round(y)}px`
}

/** How small the panel starts: about the button's size, within sensible bounds. */
export function startScale(panel: RectLike, launcher: RectLike | null): number {
  if (!launcher || panel.width <= 0 || panel.height <= 0) return 0.2
  const scale = Math.max(launcher.width / panel.width, launcher.height / panel.height)
  return Math.min(0.5, Math.max(0.1, Math.round(scale * 1000) / 1000))
}
