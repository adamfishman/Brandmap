-- Duplicate cleanup (Plan 1). A merged-away row is kept, inactive, pointing at the row it
-- was merged into, so old links and URLs can redirect and the merge can be traced or undone.
-- merged_into_id always names the final survivor: merging a survivor later repoints these.
ALTER TABLE stores ADD COLUMN merged_into_id INTEGER REFERENCES stores(id);
ALTER TABLE brands ADD COLUMN merged_into_id INTEGER REFERENCES brands(id);

-- One row per merge: what was merged into what, why, and the loser as it was
-- (its row, store or brand links and collabs, as JSON) so it can be put back by hand.
CREATE TABLE IF NOT EXISTS merges (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,             -- 'store' | 'brand'
  loser_id    INTEGER NOT NULL,
  survivor_id INTEGER NOT NULL,
  tier        TEXT NOT NULL,             -- the rule that matched: S1, S3, B1, ... or 'manual'
  reason      TEXT,
  method      TEXT NOT NULL,             -- 'auto' | 'admin' | 'enrich'
  snapshot    TEXT NOT NULL,             -- JSON
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_merges_created ON merges(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_merges_loser ON merges(kind, loser_id);

-- Pairs an admin said are not the same, so the review queue never offers them again.
-- Stored with the lower id first.
CREATE TABLE IF NOT EXISTS not_duplicates (
  kind      TEXT NOT NULL,
  a_id      INTEGER NOT NULL,
  b_id      INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (kind, a_id, b_id)
);
