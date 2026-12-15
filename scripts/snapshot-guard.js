const fs = require('node:fs');

/**
 * Format fetch / network errors including Node undici `cause` details
 * (e.g. UND_ERR_CONNECT_TIMEOUT, ECONNRESET, CERT_HAS_EXPIRED) instead of
 * the bare "fetch failed" message.
 */
function formatFetchError(err) {
  if (!err) return 'unknown error';
  const msg = err.message || String(err);
  const cause = err.cause;
  if (!cause || typeof cause !== 'object') return msg;
  const code = cause.code || cause.name;
  const detail = cause.message && cause.message !== msg ? cause.message : '';
  const extra = [code, detail].filter(Boolean).join(': ');
  return extra ? `${msg} (${extra})` : msg;
}

function readJsonOrNull(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function isNonEmptyData(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') {
    return Object.values(value).some((v) => Array.isArray(v) && v.length > 0);
  }
  return false;
}

/**
 * Decide whether an array JSON snapshot (e.g. market-rest-days.json) should be
 * written to disk. Never lets an empty pull wipe a previously populated file,
 * and skips writing when the serialized array is unchanged.
 */
function shouldWriteArraySnapshot(nextRecords, filePath) {
  const existing = readJsonOrNull(filePath);
  const existingArr = Array.isArray(existing) ? existing : [];
  if (nextRecords.length === 0 && existingArr.length > 0) {
    return { write: false, reason: 'empty_preserved', existingCount: existingArr.length };
  }
  if (existing !== null && JSON.stringify(existingArr) === JSON.stringify(nextRecords)) {
    return { write: false, reason: 'unchanged', existingCount: existingArr.length };
  }
  return { write: true, reason: 'updated', existingCount: existingArr.length };
}

/**
 * Decide whether an `{ metadata, data }` snapshot (e.g. latest-opendata.json,
 * latest-livestock.json) should be written. Preserves existing non-empty data
 * when the fresh payload is empty or unchanged so failed runs do not wipe data
 * or create spurious timestamp-only commits.
 */
function shouldWriteEnvelopeSnapshot(nextData, filePath, options = {}) {
  const { requireFreshUpdate = false, hasFreshUpdate = true } = options;
  const existing = readJsonOrNull(filePath);
  const existingData = existing && typeof existing === 'object' ? existing.data : null;
  const hasExisting = isNonEmptyData(existingData);
  const hasNext = isNonEmptyData(nextData);

  if (!hasNext && hasExisting) {
    return { write: false, reason: 'empty_preserved' };
  }
  if (requireFreshUpdate && !hasFreshUpdate && hasExisting) {
    return { write: false, reason: 'no_fresh_update' };
  }
  if (hasExisting && JSON.stringify(existingData) === JSON.stringify(nextData)) {
    return { write: false, reason: 'unchanged' };
  }
  return { write: true, reason: 'updated' };
}

module.exports = {
  formatFetchError,
  shouldWriteArraySnapshot,
  shouldWriteEnvelopeSnapshot,
};
