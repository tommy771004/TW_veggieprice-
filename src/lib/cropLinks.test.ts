import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cropPageHref } from './cropLinks.ts'

test('answer sources link to the crop page and its price chart', () => {
  assert.equal(cropPageHref('高麗菜'), '/produce/%E9%AB%98%E9%BA%97%E8%8F%9C')
  assert.equal(cropPageHref('高麗菜', true), '/produce/%E9%AB%98%E9%BA%97%E8%8F%9C#price-trend')
  // Names with spaces or slashes stay one path segment.
  assert.equal(cropPageHref(' 甘藍/初秋 '), '/produce/%E7%94%98%E8%97%8D%2F%E5%88%9D%E7%A7%8B')
  assert.equal(cropPageHref(''), undefined)
  assert.equal(cropPageHref('   ', true), undefined)
})
