// SQL shared by the review page (app/lib/db.server.ts) and brand triage (worker/brand-triage.ts)

// Researched pending brands (alias b): close calls for /admin/review. One whose research came
// back empty ("no usable answer") isn't, and stays with the unresearched leads.
export const CLOSE_CALL_SQL = `(b.fit_score IS NOT NULL
  OR (b.enriched_at IS NOT NULL AND (b.sustainability_notes IS NOT NULL OR b.website_url IS NOT NULL)))`;
