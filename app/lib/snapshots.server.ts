// Saved results of queries that read every brand (migration 0015). A snapshot is kept with the
// data version it was built from (data_versions, migration 0013) and rebuilt when that version
// has moved or it is older than maxAgeSeconds. A fresh one costs two row reads in one query;
// a rebuild costs whatever build() reads plus one write. With no version (null) a snapshot
// goes stale only with age; refresh rebuilds it at once.

export type SnapshotVersion = "brands" | "brands_public";

export async function cachedSnapshot<T>(
  db: D1Database,
  name: string,
  version: SnapshotVersion | null,
  maxAgeSeconds: number,
  build: () => Promise<T>,
  refresh = false,
): Promise<T> {
  let current: number | null = null;
  const age = `-${Math.floor(maxAgeSeconds)} seconds`;
  try {
    if (version === null) {
      current = 0;
      if (!refresh) {
        const row = await db.prepare(`SELECT body FROM snapshots WHERE name = ? AND built_at > datetime('now', ?)`)
          .bind(name, age).first<{ body: string }>();
        if (row) return JSON.parse(row.body) as T;
      }
    } else {
      const row = await db.prepare(`
        SELECT v.version AS version, s.body AS body,
          (s.version = v.version AND s.built_at > datetime('now', ?)) AS fresh
        FROM data_versions v LEFT JOIN snapshots s ON s.name = ?
        WHERE v.name = ?
      `).bind(age, name, version)
        .first<{ version: number; body: string | null; fresh: number | null }>();
      if (!refresh && row?.fresh === 1 && row.body !== null) return JSON.parse(row.body) as T;
      current = row?.version ?? null;
    }
  } catch (err) {
    // Before migration 0015 has run there is no snapshots table: build every time.
    if (!/no such table/i.test(String(err))) throw err;
    current = null;
  }

  // The version read above, from before the build: if a change lands while building, the
  // snapshot is saved under the older version and the next read rebuilds it.
  const value = await build();
  if (current !== null) {
    try {
      await db.prepare(`
        INSERT INTO snapshots (name, version, built_at, body) VALUES (?, ?, datetime('now'), ?)
        ON CONFLICT(name) DO UPDATE SET version = excluded.version, built_at = excluded.built_at, body = excluded.body
      `).bind(name, current, JSON.stringify(value)).run();
    } catch (err) {
      // The page still has its data; the next view tries the save again.
      console.error(`snapshot ${name} not saved`, err);
    }
  }
  return value;
}
