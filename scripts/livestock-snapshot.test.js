const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mergeLivestockSnapshot, readLivestockSnapshot } = require('./livestock-snapshot');

test('a failed run keeps every previous table instead of writing empty arrays', () => {
  const previous = {
    pork: [{ TransDate: '1151209', MarketName: '台北', TransNum_AvgPrice: 80 }],
    egg_chicken: [{ TransDate: '2026/12/09', egg_Price: 35 }],
  };
  const fresh = { egg_chicken: [], red_feather: [], goose_duck: [], sheep: [], pork: [] };
  const { data, kept } = mergeLivestockSnapshot(fresh, previous);
  assert.deepEqual(data.pork, previous.pork);
  assert.deepEqual(data.egg_chicken, previous.egg_chicken);
  assert.deepEqual(data.sheep, []);
  assert.deepEqual(kept.sort(), ['egg_chicken', 'pork']);
});

test('fresh rows replace the previous table', () => {
  const previous = { pork: [{ TransDate: '1151208' }] };
  const fresh = { pork: [{ TransDate: '1151209' }] };
  const { data, kept } = mergeLivestockSnapshot(fresh, previous);
  assert.deepEqual(data.pork, [{ TransDate: '1151209' }]);
  assert.deepEqual(kept, []);
});

test('missing or corrupt snapshot reads as null', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livestock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readLivestockSnapshot(path.join(dir, 'none.json')), null);
  fs.writeFileSync(path.join(dir, 'bad.json'), '{oops');
  assert.equal(readLivestockSnapshot(path.join(dir, 'bad.json')), null);
  fs.writeFileSync(path.join(dir, 'ok.json'), '{"data":{"pork":[1]}}');
  assert.deepEqual(readLivestockSnapshot(path.join(dir, 'ok.json')), { pork: [1] });
});
