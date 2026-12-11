import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  newVisitorId,
  secondsUntilTaipeiMidnight,
  signVisitorId,
  taipeiDayKey,
  usageKey,
  verifyVisitorCookie,
} from './assistantQuotaCore.ts'

test('day key and reset follow Taiwan midnight', () => {
  // 2026-12-10 15:59:59Z is 23:59:59 in Taipei; one second later is the next day there.
  const beforeMidnight = Date.UTC(2026, 11, 10, 15, 59, 59)
  assert.equal(taipeiDayKey(beforeMidnight), '2026-12-10')
  assert.equal(taipeiDayKey(beforeMidnight + 1000), '2026-12-11')
  assert.equal(secondsUntilTaipeiMidnight(beforeMidnight), 1)
  assert.equal(secondsUntilTaipeiMidnight(beforeMidnight + 1000), 24 * 60 * 60)
})

test('visitor cookie round-trips and rejects tampering', () => {
  const secret = 'test-secret'
  const id = newVisitorId()
  assert.match(id, /^[A-Za-z0-9_-]{22}$/)
  const cookie = signVisitorId(id, secret)
  assert.equal(verifyVisitorCookie(cookie, secret), id)
  assert.equal(verifyVisitorCookie(cookie, 'other-secret'), null)
  assert.equal(verifyVisitorCookie(`${newVisitorId()}.${cookie.split('.')[1]}`, secret), null)
  assert.equal(verifyVisitorCookie(`${cookie}.extra`, secret), null)
  assert.equal(verifyVisitorCookie('', secret), null)
  assert.equal(verifyVisitorCookie(undefined, secret), null)
  assert.equal(verifyVisitorCookie('not-a-cookie', secret), null)
})

test('usage keys are hashed and separate visitors from IPs', () => {
  const key = usageKey('ip', '192.0.2.1', 's')
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.ok(!key.includes('192'))
  assert.notEqual(usageKey('visitor', '192.0.2.1', 's'), key)
  assert.notEqual(usageKey('ip', '192.0.2.1', 'other'), key)
})
