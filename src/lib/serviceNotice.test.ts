import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isNoticeActive, shouldShowNotice, type ServiceNotice } from './serviceNotice.ts'

const notice: ServiceNotice = {
  id: 'test-notice',
  startsAt: '2026-12-22T00:00:00+08:00',
  endsAt: '2026-12-29T23:59:59+08:00',
  emoji: 'e',
  title: 't',
  sections: [],
}

describe('isNoticeActive', () => {
  it('is off before the window, in Taiwan time', () => {
    // 2026-12-21 23:59 in Taipei
    assert.equal(isNoticeActive(notice, new Date('2026-12-21T15:59:00Z')), false)
  })

  it('is on from the first second of the start day in Taipei', () => {
    assert.equal(isNoticeActive(notice, new Date('2026-12-21T16:00:00Z')), true)
  })

  it('is still on at the last second of the end day', () => {
    assert.equal(isNoticeActive(notice, new Date('2026-12-29T15:59:59Z')), true)
  })

  it('turns itself off after the end', () => {
    assert.equal(isNoticeActive(notice, new Date('2026-12-29T16:00:00Z')), false)
  })

  it('is off when there is no notice or the dates are invalid', () => {
    assert.equal(isNoticeActive(null, new Date('2026-12-23T00:00:00Z')), false)
    assert.equal(
      isNoticeActive({ ...notice, endsAt: 'not a date' }, new Date('2026-12-23T00:00:00Z')),
      false,
    )
  })
})

describe('shouldShowNotice', () => {
  const inWindow = new Date('2026-12-23T00:00:00Z')

  it('shows an active notice that was not dismissed', () => {
    assert.equal(shouldShowNotice(notice, inWindow, null), true)
  })

  it('hides it once this notice was dismissed', () => {
    assert.equal(shouldShowNotice(notice, inWindow, 'test-notice'), false)
  })

  it('shows a new notice even when an older one was dismissed', () => {
    assert.equal(shouldShowNotice(notice, inWindow, 'older-notice'), true)
  })

  it('never shows outside the window', () => {
    assert.equal(shouldShowNotice(notice, new Date('2026-12-30T00:00:00Z'), null), false)
  })
})
