const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  formatFetchError,
  shouldWriteArraySnapshot,
  shouldWriteEnvelopeSnapshot,
} = require('./snapshot-guard');

test('formatFetchError appends cause code and detail when present', () => {
  const cause = Object.assign(new Error('Connect Timeout Error'), {
    code: 'UND_ERR_CONNECT_TIMEOUT',
  });
  const err = new Error('fetch failed', { cause });
  assert.equal(
    formatFetchError(err),
    'fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error)',
  );
  assert.equal(formatFetchError(new Error('HTTP 503')), 'HTTP 503');
});

test('shouldWriteArraySnapshot preserves existing data on empty pull and skips unchanged writes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-arr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'market-rest-days.json');

  // Missing file: allow writing initial snapshot.
  assert.equal(shouldWriteArraySnapshot([{ date: '2026-12-17' }], filePath).write, true);

  fs.writeFileSync(filePath, JSON.stringify([{ date: '2026-12-17' }]));
  // Empty fetch must not wipe existing records.
  const emptyDecision = shouldWriteArraySnapshot([], filePath);
  assert.equal(emptyDecision.write, false);
  assert.equal(emptyDecision.reason, 'empty_preserved');
  assert.equal(emptyDecision.existingCount, 1);

  // Identical data skips rewrite.
  assert.equal(shouldWriteArraySnapshot([{ date: '2026-12-17' }], filePath).reason, 'unchanged');

  // New data triggers write.
  assert.equal(
    shouldWriteArraySnapshot([{ date: '2026-12-17' }, { date: '2026-12-21' }], filePath).write,
    true,
  );
});

test('shouldWriteEnvelopeSnapshot preserves existing data when empty, unchanged, or no fresh update', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'latest-opendata.json');

  // Missing file writes even when requireFreshUpdate is set.
  assert.equal(
    shouldWriteEnvelopeSnapshot([{ CropName: '甘藍' }], filePath, {
      requireFreshUpdate: true,
      hasFreshUpdate: false,
    }).write,
    true,
  );

  fs.writeFileSync(
    filePath,
    JSON.stringify({ metadata: { lastUpdated: '2026-12-15T00:00:00Z' }, data: [{ CropName: '甘藍' }] }),
  );

  // Never wipe existing non-empty data with an empty array.
  assert.equal(shouldWriteEnvelopeSnapshot([], filePath).reason, 'empty_preserved');

  // Failed run with no fresh daily files must not shrink or re-stamp the envelope.
  assert.equal(
    shouldWriteEnvelopeSnapshot([{ CropName: '香蕉' }], filePath, {
      requireFreshUpdate: true,
      hasFreshUpdate: false,
    }).reason,
    'no_fresh_update',
  );

  // Unchanged data skips timestamp-only churn.
  assert.equal(
    shouldWriteEnvelopeSnapshot([{ CropName: '甘藍' }], filePath, {
      requireFreshUpdate: true,
      hasFreshUpdate: true,
    }).reason,
    'unchanged',
  );

  // Fresh, changed data writes.
  assert.equal(
    shouldWriteEnvelopeSnapshot([{ CropName: '甘藍' }, { CropName: '番茄' }], filePath, {
      requireFreshUpdate: true,
      hasFreshUpdate: true,
    }).write,
    true,
  );
});
