-- Merging a brand repoints the rows merged into it earlier (UPDATE brands ... WHERE
-- merged_into_id = ?, worker/merge.ts), which read every brand without an index.
CREATE INDEX IF NOT EXISTS idx_brands_merged_into ON brands(merged_into_id);
