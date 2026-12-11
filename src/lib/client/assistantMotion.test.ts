import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CLOSE_SPRING,
  OPEN_SPRING,
  springEasing,
  springPosition,
  startScale,
  transformOrigin,
} from './assistantMotion.ts'

test('opening spring starts at 0, overshoots a little and ends at 1', () => {
  const { easing, durationMs, points } = springEasing(OPEN_SPRING)
  assert.equal(points[0], 0)
  assert.equal(points[points.length - 1], 1)
  const peak = Math.max(...points)
  assert.ok(peak > 1 && peak < 1.06, `peak ${peak}`)
  assert.ok(durationMs >= 400 && durationMs <= 900, `duration ${durationMs}`)
  assert.match(easing, /^linear\(0, [\d., ]+, 1\)$/)
})

test('closing spring never overshoots and is shorter than opening', () => {
  const close = springEasing(CLOSE_SPRING)
  const open = springEasing(OPEN_SPRING)
  assert.ok(Math.max(...close.points) <= 1)
  for (let i = 1; i < close.points.length; i++) assert.ok(close.points[i] >= close.points[i - 1])
  assert.ok(close.durationMs < open.durationMs)
})

test('spring position at rest and well after release', () => {
  assert.equal(springPosition(OPEN_SPRING, 0), 0)
  assert.ok(Math.abs(springPosition(OPEN_SPRING, 1.5) - 1) < 0.001)
  assert.ok(Math.abs(springPosition(CLOSE_SPRING, 1.5) - 1) < 0.001)
})

test('panel grows out of the centre of the button', () => {
  // Phone: bottom sheet across the screen, button at the bottom left.
  const sheet = { left: 0, top: 120, width: 390, height: 724 }
  const button = { left: 16, top: 740, width: 96, height: 48 }
  assert.equal(transformOrigin(sheet, button), '64px 644px')
  assert.equal(transformOrigin(sheet, null), 'bottom center')
})

test('panel starts about the size of the button, within bounds', () => {
  const sheet = { left: 0, top: 120, width: 390, height: 724 }
  assert.equal(startScale(sheet, { left: 16, top: 740, width: 96, height: 48 }), 0.246)
  assert.equal(startScale(sheet, { left: 0, top: 0, width: 4, height: 4 }), 0.1)
  assert.equal(startScale(sheet, { left: 0, top: 0, width: 390, height: 724 }), 0.5)
  assert.equal(startScale(sheet, null), 0.2)
  assert.equal(startScale({ left: 0, top: 0, width: 0, height: 0 }, null), 0.2)
})
