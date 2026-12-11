const fs = require('node:fs');

/** Tables written to public/data/latest-livestock.json. */
const LIVESTOCK_TABLES = ['egg_chicken', 'red_feather', 'goose_duck', 'sheep', 'pork'];

/** Read the `data` object of an existing livestock snapshot; null when missing or corrupt. */
function readLivestockSnapshot(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return parsed && typeof parsed.data === 'object' && parsed.data !== null
      ? parsed.data
      : null;
  } catch {
    return null;
  }
}

/**
 * Merge freshly fetched livestock tables over the previous snapshot.
 *
 * MOA is sometimes unreachable from the runner for a whole run. Writing those
 * empty results straight to disk wiped every 肉品 price on the site, so a table
 * that came back empty keeps its previous rows instead. A table with fresh rows
 * always replaces the old one.
 */
function mergeLivestockSnapshot(fresh, previous) {
  const merged = {};
  const kept = [];
  for (const name of LIVESTOCK_TABLES) {
    const freshRows = Array.isArray(fresh?.[name]) ? fresh[name] : [];
    const previousRows = Array.isArray(previous?.[name]) ? previous[name] : [];
    if (freshRows.length > 0) {
      merged[name] = freshRows;
    } else {
      merged[name] = previousRows;
      if (previousRows.length > 0) kept.push(name);
    }
  }
  return { data: merged, kept };
}

module.exports = { LIVESTOCK_TABLES, readLivestockSnapshot, mergeLivestockSnapshot };
