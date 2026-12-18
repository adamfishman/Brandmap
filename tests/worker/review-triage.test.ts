import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';
import {
  dailyResearchLimit, loadPendingLeads, queueBrandResearch, rankPendingBrands, rejectSetAside, runBrandResearch, setAsideReason,
  triageLead,
} from '../../worker/brand-triage';
import { applyEnrichment, fitScore } from '../../worker/brand-enrich';
import { findStoreWebsite, parseWebsiteAnswerDetail, websiteMatchesName } from '../../worker/website-finder';
import { runQueuedMaintenance } from '../../worker/maintenance';
import {
  countCloseCallBrands, dismissSuggestedWebsite, getAutoPublishedBrands, getCloseCallBrands, getWebsiteSuggestions,
  publishPendingBrand, publishRejectedBrand, rejectBrandInReview,
} from '~/lib/db.server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

const claudeText = (text: string) => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });

function freshEnv() {
  const db = makeD1(MIGRATIONS);
  const queue = { send: vi.fn(async () => {}), sendBatch: vi.fn(async (_m: { body: unknown }[]) => {}) };
  return { db, queue, env: { DB: db, ANTHROPIC_API_KEY: 'test-key', ENVIRONMENT: 'test', SCRAPE_QUEUE: queue, ...ACCESS_ENV } as any };
}

// Three shops: Good Shop and Fine Shop carry three curated brands each, General Store none
async function seed(db: D1Database) {
  await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (1, 'Good Shop', 'good'), (2, 'Fine Shop', 'fine'), (3, 'General Store', 'general')`).run();
  await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'orSlow', 'orslow', '[]'), (2, 'Yuketen', 'yuketen', '[]'), (3, 'Kapital', 'kapital', '[]')`).run();
  for (const store of [1, 2]) for (const brand of [1, 2, 3]) {
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (?, ?)`).bind(brand, store).run();
  }
}

async function pending(db: D1Database, id: number, name: string, stores: number[]) {
  await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, include_in_global, review_status) VALUES (?, ?, ?, '[]', 0, 0, 'pending')`)
    .bind(id, name, `p${id}`).run();
  for (const s of stores) {
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (?, ?, 0, 'store_site')`).bind(id, s).run();
  }
}

const row = (db: D1Database, id: number) => db.prepare(`SELECT * FROM brands WHERE id = ?`).bind(id).first<any>();

describe('triageLead', () => {
  it('ranks brands by the stores carrying them that already carry Brandmap brands', () => {
    expect(triageLead({ name: 'Anatomica', storeCount: 3, goodStoreCount: 2, alongside: ['orSlow', 'Yuketen'] }))
      .toEqual({ level: 'strong', rank: 9, reason: 'At 2 stores that also carry orSlow and Yuketen' });
    expect(triageLead({ name: 'X', storeCount: 1, goodStoreCount: 1, alongside: ['orSlow'], storeNames: ['Good Shop'] }))
      .toMatchObject({ level: 'some', reason: 'At Good Shop, which also carries orSlow' });
    expect(triageLead({ name: 'X', storeCount: 4, goodStoreCount: 0 }))
      .toMatchObject({ level: 'some', reason: "At 4 stores, none of them carrying much of what's on Brandmap" });
    expect(triageLead({ name: 'X', storeCount: 1, goodStoreCount: 0, storeNames: ['General Store'] }))
      .toMatchObject({ level: 'weak', reason: 'Only at General Store, which carries few Brandmap brands' });
    expect(triageLead({ name: 'X', storeCount: 0, goodStoreCount: 0 })).toMatchObject({ level: 'weak', reason: 'Not linked to any store' });
  });

  it('sets aside names that are not brands', () => {
    expect(setAsideReason('Gift Card')).toBe('A store page or service, not a brand');
    expect(setAsideReason('E-Gift Certificate')).toBe('A store page or service, not a brand');
    expect(setAsideReason('ACCESSORIES')).toBe('A product category, not a brand');
    expect(setAsideReason('The Socks')).toBe('A product category, not a brand');
    expect(setAsideReason('g.gold')).toBe('Garbled name from a store page');
    expect(setAsideReason('---')).toBe('No letters or numbers in the name');
    expect(setAsideReason('1973')).toBe('Only a number');
    // A real name that contains a category word is fine
    expect(setAsideReason('Naked & Famous Denim')).toBeNull();
    expect(setAsideReason('3sixteen')).toBeNull();
    expect(triageLead({ name: 'Gift Card', storeCount: 9, goodStoreCount: 9 })).toMatchObject({ level: 'set_aside', rank: -1 });
  });

  it('reads the daily research limit, defaulting to 10', () => {
    expect(dailyResearchLimit({})).toBe(10);
    expect(dailyResearchLimit({ BRAND_RESEARCH_DAILY: '0' })).toBe(0);
    expect(dailyResearchLimit({ BRAND_RESEARCH_DAILY: '25' })).toBe(25);
    expect(dailyResearchLimit({ BRAND_RESEARCH_DAILY: 'lots' })).toBe(10);
  });
});

describe('pending leads and research queue', () => {
  it('lists unresearched brands best lead first, with the brands alongside them', async () => {
    const { db, env } = freshEnv();
    await seed(db);
    await pending(db, 10, 'Lonely Label', [3]);
    await pending(db, 11, 'Anatomica', [1, 2]);
    await pending(db, 12, 'Gift Card', [1, 2, 3]);
    await pending(db, 13, 'Researched', [1]);
    await db.prepare(`UPDATE brands SET fit_score = 60, enriched_at = datetime('now') WHERE id = 13`).run();

    const leads = await loadPendingLeads(env, 5);
    expect(leads.map((l) => [l.name, l.lead.level])).toEqual([
      ['Anatomica', 'strong'], ['Lonely Label', 'weak'], ['Gift Card', 'set_aside'],
    ]);
    expect(leads[0].lead.reason).toBe('At 2 stores that also carry Kapital, orSlow and Yuketen');
    expect(leads[1].lead.reason).toBe('Only at General Store, which carries few Brandmap brands');
  });

  it('names the curated brands sharing the most shops first, up to three', async () => {
    const { db, env } = freshEnv();
    await seed(db);
    // Fourth and fifth shops: orSlow and a fourth curated brand only, so orSlow shares three
    await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (4, 'Fourth', 'fourth'), (5, 'Fifth', 'fifth')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (4, 'anatomica', 'anatomica-c', '[]')`).run();
    for (const store of [4, 5]) await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (1, ?)`).bind(store).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (4, 4), (4, 5)`).run();
    await pending(db, 10, 'Lead', [1, 2, 4, 5]);
    // A pending brand at the same shops is not named
    await pending(db, 11, 'Also Pending', [1, 2, 4, 5]);

    const leads = await loadPendingLeads(env, 5);
    // orSlow at 4 shops, anatomica at 2 (ahead of Kapital's 2 by name, case aside), then the cut
    expect(leads.find((l) => l.id === 10)!.alongside).toEqual(['orSlow', 'anatomica', 'Kapital']);
  });

  it('marks the links of curated brands as their brand changes', async () => {
    const { db } = freshEnv();
    await seed(db);
    await pending(db, 10, 'Lead', [1, 2]);
    await pending(db, 11, 'Other', [3]);
    const marks = async () => (await db.prepare(`SELECT brand_id, store_id, curated FROM brand_stores ORDER BY brand_id, store_id`)
      .all<{ brand_id: number; store_id: number; curated: number }>()).results.map((r) => `${r.brand_id}@${r.store_id}:${r.curated}`);
    expect(await marks()).toEqual(['1@1:1', '1@2:1', '2@1:1', '2@2:1', '3@1:1', '3@2:1', '10@1:0', '10@2:0', '11@3:0']);

    // Published: its links are marked; rejected or switched off again: unmarked
    await db.prepare(`UPDATE brands SET review_status = NULL, active = 1 WHERE id = 10`).run();
    expect(await marks()).toContain('10@2:1');
    await db.prepare(`UPDATE brands SET review_status = 'rejected' WHERE id = 10`).run();
    expect(await marks()).toContain('10@2:0');
    await db.prepare(`UPDATE brands SET active = 0 WHERE id = 3`).run();
    expect(await marks()).toContain('3@1:0');

    // Merged: the loser's links lose the mark; a link moved to a curated brand gains it
    await db.prepare(`UPDATE brands SET merged_into_id = 1 WHERE id = 2`).run();
    expect(await marks()).toContain('2@1:0');
    await db.prepare(`UPDATE brand_stores SET brand_id = 1 WHERE brand_id = 11`).run();
    expect(await marks()).toContain('1@3:1');
    // A new link to a curated brand is marked; one to a pending brand isn't
    await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (4, 'New Shop', 'new')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (1, 4), (10, 3)`).run();
    expect(await marks()).toEqual(expect.arrayContaining(['1@4:1', '10@3:0']));
  });

  it('never names a brand that a stale mark calls curated', async () => {
    const { db, env } = freshEnv();
    await seed(db);
    await pending(db, 10, 'Lead', [1, 2]);
    await pending(db, 11, 'Stale', [1, 2]);
    // Set by hand, as a missed trigger would leave it
    await db.prepare(`UPDATE brand_stores SET curated = 1 WHERE brand_id = 11`).run();

    const leads = await loadPendingLeads(env, 5);
    expect(leads.find((l) => l.id === 10)!.alongside).toEqual(['Kapital', 'orSlow', 'Yuketen']);
  });

  it("counts a chain's branches as one retailer", async () => {
    const { db, env } = freshEnv();
    await seed(db);
    // Three branches of one chain, each carrying the three curated brands
    for (const id of [4, 5, 6]) {
      await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (?, ?, ?, 'https://www.chain.example/')`).bind(id, `Chain ${id}`, `c${id}`).run();
      for (const brand of [1, 2, 3]) await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (?, ?)`).bind(brand, id).run();
    }
    // Two stores whose "website" is only a map link stay separate
    await db.prepare(`UPDATE stores SET website_url = 'https://maps.google.com/?q=x' WHERE id IN (1, 2)`).run();
    await pending(db, 20, 'Chain Only', [4, 5, 6]);
    await pending(db, 21, 'Two Shops', [1, 2]);

    const leads = await loadPendingLeads(env, 5);
    expect(leads.map((l) => [l.name, l.store_count, l.good_store_count, l.lead.level])).toEqual([
      ['Two Shops', 2, 2, 'strong'], ['Chain Only', 1, 1, 'some'],
    ]);
    expect(leads[1].store_names).toEqual(['Chain 4']);
  });

  it('queues the best leads, skipping set-aside names and empty research', async () => {
    const { db, env, queue } = freshEnv();
    await seed(db);
    await pending(db, 10, 'Lonely Label', [3]);
    await pending(db, 11, 'Anatomica', [1, 2]);
    await pending(db, 12, 'Gift Card', [1, 2, 3]);
    await pending(db, 14, 'Tried Before', [1, 2]);
    await db.prepare(`UPDATE brands SET enriched_at = datetime('now') WHERE id = 14`).run();

    expect(await queueBrandResearch(env, 1)).toEqual({ queued: 1, names: ['Anatomica'] });
    expect(await queueBrandResearch(env, 0)).toEqual({ queued: 0, names: [] });
    await queueBrandResearch(env, 10);
    const sent = queue.sendBatch.mock.calls.flatMap(([m]) => m.map((x) => x.body));
    expect(sent).toEqual([
      { kind: 'maintenance', task: 'research_brands', id: 11 },
      { kind: 'maintenance', task: 'research_brands', id: 11 },
      { kind: 'maintenance', task: 'research_brands', id: 10 },
    ]);
  });

  it('runs queued research once, holding a close call for review', async () => {
    const { db, env } = freshEnv();
    await seed(db);
    await pending(db, 11, 'Anatomica', [1, 2]);
    const fetchMock = vi.fn(async (url: string) => url.includes('wikidata')
      ? Response.json({ search: [] })
      : claudeText(JSON.stringify({ is_brand: true, fit_score: 62, fit_reason: 'Japanese label, little on production',
        website_url: 'https://anatomica.example', description: 'Tokyo store label.' })));
    vi.stubGlobal('fetch', fetchMock);

    await runQueuedMaintenance(env, { kind: 'maintenance', task: 'research_brands', id: 11 });
    expect(await row(db, 11)).toMatchObject({
      review_status: 'pending', active: 0, fit_score: 62, review_note: 'Japanese label, little on production',
      website_url: 'https://anatomica.example', sustainability_notes: 'Tokyo store label.', auto_published_at: null,
    });
    // Researched: a second message costs nothing
    await runBrandResearch(env, 11);
    expect(fetchMock.mock.calls.filter(([u]) => u.includes('anthropic'))).toHaveLength(1);
    expect((await loadPendingLeads(env)).map((l) => l.id)).toEqual([]);
  });

  it('skips queued research for an hour after a call fails for lack of credits', async () => {
    const { db, env } = freshEnv();
    await pending(db, 11, 'Anatomica', []);
    await db.prepare(`INSERT INTO ai_usage_events (task, model, error) VALUES ('enrich_brands', 'claude-haiku-5-5', 'Your credit balance is too low to access the Anthropic API')`).run();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await runBrandResearch(env, 11);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the brand unresearched when the call fails', async () => {
    const { db, env } = freshEnv();
    await pending(db, 11, 'Anatomica', []);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('wikidata')
      ? Response.json({ search: [] }) : new Response('boom', { status: 500 })));
    await runBrandResearch(env, 11);
    expect(await row(db, 11)).toMatchObject({ review_status: 'pending', enriched_at: null });
  });

  it('reads leads from the saved ranking, ranking once when nothing is saved', async () => {
    const { db, env } = freshEnv();
    await seed(db);
    await pending(db, 11, 'Anatomica', [1, 2]);
    await pending(db, 10, 'Lonely Label', [3]);
    expect((await loadPendingLeads(env)).map((l) => [l.name, l.lead.level, l.ranked])).toEqual([
      ['Anatomica', 'strong', true], ['Lonely Label', 'weak', true],
    ]);
    expect(await db.prepare(`SELECT brand_id, store_count, good_store_count, store_names FROM brand_leads ORDER BY brand_id`).all().then((r) => r.results))
      .toEqual([
        { brand_id: 10, store_count: 1, good_store_count: 0, store_names: 'General Store' },
        { brand_id: 11, store_count: 2, good_store_count: 2, store_names: 'Fine Shop\u001fGood Shop' },
      ]);

    // New links wait for the next ranking; a brand found meanwhile sorts last and isn't researched
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (10, 1), (10, 2)`).run();
    await pending(db, 12, 'Newcomer', [1, 2]);
    let leads = await loadPendingLeads(env);
    expect(leads.map((l) => [l.name, l.store_count, l.ranked])).toEqual([
      ['Anatomica', 2, true], ['Lonely Label', 1, true], ['Newcomer', 0, false],
    ]);
    expect(leads[2].lead).toEqual({ level: 'weak', rank: -0.5, reason: 'Found since the last ranking; ranked tonight' });
    expect((await queueBrandResearch(env, 10)).names).toEqual(['Anatomica', 'Lonely Label']);

    await rankPendingBrands(env);
    leads = await loadPendingLeads(env);
    expect(leads.map((l) => [l.name, l.store_count, l.lead.level])).toEqual([
      ['Lonely Label', 3, 'strong'], ['Anatomica', 2, 'strong'], ['Newcomer', 2, 'strong'],
    ]);
  });

  it('ranks on a page load only before any ranking has run', async () => {
    const { db, env } = freshEnv();
    await seed(db);
    // Nothing waiting at the last ranking: brand_leads is empty, but a ranking ran
    await rankPendingBrands(env);
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM brand_leads`).first('n')).toBe(0);
    await pending(db, 11, 'Anatomica', [1, 2]);
    const leads = await loadPendingLeads(env);
    expect(leads.map((l) => [l.name, l.ranked, l.lead.level])).toEqual([['Anatomica', false, 'weak']]);
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM brand_leads`).first('n')).toBe(0);
  });

  it('drops brands no longer pending, keeps close calls, and rewrites only changed rows', async () => {
    const { db, env } = freshEnv();
    await seed(db);
    await pending(db, 10, 'Lonely Label', [3]);
    await pending(db, 11, 'Anatomica', [1, 2]);
    await pending(db, 12, 'Held', [1]);
    await rankPendingBrands(env);
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM brand_leads`).first('n')).toBe(3);

    await db.prepare(`UPDATE brands SET review_status = NULL, active = 1 WHERE id = 11`).run();
    await db.prepare(`UPDATE brands SET fit_score = 55, enriched_at = datetime('now') WHERE id = 12`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (10, 1)`).run();
    const results = await rankPendingBrands(env).then(() => db.prepare(`SELECT * FROM brand_leads`).all().then((r) => r.results));
    expect(results).toEqual([
      { brand_id: 10, store_count: 2, good_store_count: 1, us_store_count: 2, store_names: 'Good Shop\u001fGeneral Store' },
      // A close call keeps its counts, so the review page can list close calls at US shops first
      { brand_id: 12, store_count: 1, good_store_count: 1, us_store_count: 1, store_names: 'Good Shop' },
    ]);

    // Nothing changed: the only write is the ranking time
    const n0 = await db.prepare(`SELECT total_changes() AS n`).first<number>('n');
    await rankPendingBrands(env);
    expect(await db.prepare(`SELECT total_changes() AS n`).first('n')).toBe(n0! + 1);
  });

  it('ranks with at most two COUNT(DISTINCT) terms, which is all D1 accepts in that query', async () => {
    // better-sqlite3 runs any number of them, but production D1 refused the ranking with a
    // third ("more than 100 aggregate terms") and every nightly ranking failed silently
    const { db, env } = freshEnv();
    const prepare = vi.spyOn(db, 'prepare');
    await rankPendingBrands(env);
    const ranking = prepare.mock.calls.map(([sql]) => String(sql)).find((sql) => sql.includes('INSERT INTO brand_leads'))!;
    const code = ranking.replace(/--[^\n]*/g, '');
    expect((code.match(/COUNT\(\s*DISTINCT/gi) ?? []).length).toBeLessThanOrEqual(2);
  });

  describe('nightly ranking of changed leads only', () => {
    const leadRows = (db: D1Database) => db.prepare(`SELECT * FROM brand_leads ORDER BY brand_id`).all().then((r) => r.results);
    const dirtyCount = (db: D1Database) => db.prepare(`
      SELECT (SELECT COUNT(*) FROM lead_dirty_brands) + (SELECT COUNT(*) FROM lead_dirty_stores) + (SELECT COUNT(*) FROM lead_dirty_hosts) AS n
    `).first<number>('n');

    // A small world: chains sharing a website, single shops, map-only "websites", curated and
    // pending brands, every pending brand linked to a few stores
    async function world(db: D1Database) {
      const site = (i: number) => [null, 'https://www.chain-a.example/', 'http://chain-b.example/shop', 'https://maps.google.com/?q=x', `https://shop${i}.example`][i % 5];
      for (let i = 1; i <= 16; i++) {
        await db.prepare(`INSERT INTO stores (id, name, slug, country, website_url) VALUES (?, ?, ?, ?, ?)`)
          .bind(i, `Shop ${String.fromCharCode(64 + i)}`, `s${i}`, i % 3 ? 'US' : 'JP', site(i)).run();
      }
      for (let b = 1; b <= 6; b++) {
        await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (?, ?, ?, '[]')`).bind(b, `Curated ${b}`, `c${b}`).run();
        for (let i = b; i <= 16; i += b + 1) await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (?, ?)`).bind(b, i).run();
      }
      for (let b = 10; b < 30; b++) {
        await pending(db, b, `Label ${b}`, [1 + (b % 16), 1 + ((b * 7) % 16), 1 + ((b * 3) % 16)].filter((v, i, a) => a.indexOf(v) === i));
      }
    }

    // Every kind of change the triggers watch, picked by a seeded generator
    async function randomChange(db: D1Database, rand: () => number) {
      const pick = (n: number) => 1 + Math.floor(rand() * n);
      const brand = () => (rand() < 0.3 ? pick(6) : 9 + pick(20));
      switch (Math.floor(rand() * 11)) {
        case 0: await db.prepare(`INSERT OR IGNORE INTO brand_stores (brand_id, store_id) SELECT ?, id FROM stores WHERE id = ?`).bind(brand(), pick(16)).run(); break;
        case 1: await db.prepare(`DELETE FROM brand_stores WHERE id = (SELECT id FROM brand_stores ORDER BY random() LIMIT 1)`).run(); break;
        case 2: await db.prepare(`UPDATE brands SET review_status = NULL, active = 1 WHERE id = ?`).bind(brand()).run(); break;
        case 3: await db.prepare(`UPDATE brands SET review_status = 'rejected', active = 0 WHERE id = ?`).bind(brand()).run(); break;
        case 4: await db.prepare(`UPDATE brands SET review_status = 'pending', active = 0 WHERE id = ?`).bind(brand()).run(); break;
        case 5: {
          // A merge: links repointed to the kept brand, the copy marked merged
          const [from, to] = [brand(), brand()];
          if (from === to) break;
          await db.prepare(`UPDATE OR IGNORE brand_stores SET brand_id = ? WHERE brand_id = ?`).bind(to, from).run();
          await db.prepare(`DELETE FROM brand_stores WHERE brand_id = ?`).bind(from).run();
          await db.prepare(`UPDATE brands SET merged_into_id = ?, active = 0 WHERE id = ?`).bind(to, from).run();
          break;
        }
        case 6: await db.prepare(`UPDATE stores SET website_url = ? WHERE id = ?`)
          .bind(['https://chain-a.example', 'https://new.example/x', null, 'https://instagram.com/x'][pick(4) - 1], pick(16)).run(); break;
        case 7: await db.prepare(`UPDATE stores SET country = CASE country WHEN 'US' THEN 'JP' ELSE 'US' END WHERE id = ?`).bind(pick(16)).run(); break;
        case 8: await db.prepare(`UPDATE stores SET name = 'A ' || name WHERE id = ?`).bind(pick(16)).run(); break;
        case 9: await db.prepare(`DELETE FROM stores WHERE id = ?`).bind(pick(16)).run(); break;
        case 10: {
          const id = 100 + pick(900);
          if (!(await row(db, id))) await pending(db, id, `New ${id}`, [pick(16)]);
          break;
        }
      }
    }

    it('after any mix of changes, matches a full ranking', async () => {
      let seedValue = 7;
      const rand = () => ((seedValue = (seedValue * 1103515245 + 12345) % 2147483648) / 2147483648);
      for (let run = 0; run < 12; run++) {
        const { db, env } = freshEnv();
        await world(db);
        expect(await rankPendingBrands(env)).toEqual({ full: true });
        for (let night = 0; night < 4; night++) {
          for (let i = 0; i < 1 + Math.floor(rand() * 6); i++) await randomChange(db, rand);
          expect(await rankPendingBrands(env)).toEqual({ full: false });
          expect(await dirtyCount(db)).toBe(0);
          const nightly = await leadRows(db);
          await rankPendingBrands(env, { full: true });
          expect(nightly, `run ${run}, night ${night}`).toEqual(await leadRows(db));
        }
      }
    });

    it('recounts only the brands whose counts could have changed', async () => {
      const { db, env } = freshEnv();
      await seed(db);
      await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (4, 'Other Shop', 'other')`).run();
      await pending(db, 10, 'Lonely Label', [3]);
      await pending(db, 11, 'Anatomica', [1, 2]);
      await pending(db, 12, 'Elsewhere', [4]);
      await rankPendingBrands(env);
      // Planted wrong counts show which rows a nightly ranking recounts
      await db.prepare(`UPDATE brand_leads SET store_count = 99`).run();

      // A new link for Lonely Label; Good Shop gets a curated brand, so Anatomica (stocked
      // there) is recounted too; nothing touched Other Shop, so Elsewhere isn't
      await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (10, 3)`).run().catch(() => {});
      await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (10, 1)`).run();
      await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (4, 'Yuketen 2', 'y2', '[]')`).run();
      await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (4, 1)`).run();
      expect(await rankPendingBrands(env)).toEqual({ full: false });
      expect((await leadRows(db)).map((r: any) => [r.brand_id, r.store_count])).toEqual([[10, 2], [11, 2], [12, 99]]);

      // Nothing changed since: nothing is recounted, and the only write is the ranking time
      const n0 = await db.prepare(`SELECT total_changes() AS n`).first<number>('n');
      await rankPendingBrands(env);
      expect(await db.prepare(`SELECT total_changes() AS n`).first('n')).toBe(n0! + 1);
    });

    it('recounts a whole chain when one branch changes, and the branches a store left', async () => {
      const { db, env } = freshEnv();
      await seed(db);
      for (const id of [4, 5]) {
        await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (?, ?, ?, 'https://chain.example')`).bind(id, `Chain ${id}`, `c${id}`).run();
      }
      await pending(db, 20, 'At Branch 5', [5]);
      await pending(db, 21, 'At Good Shop', [1]);
      await rankPendingBrands(env);
      expect((await leadRows(db)).map((r: any) => [r.brand_id, r.good_store_count])).toEqual([[20, 0], [21, 1]]);

      // Branch 4 starts carrying three curated brands: the chain now counts as a good store
      for (const brand of [1, 2, 3]) await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (?, 4)`).bind(brand).run();
      await rankPendingBrands(env);
      expect((await leadRows(db)).map((r: any) => [r.brand_id, r.good_store_count])).toEqual([[20, 1], [21, 1]]);

      // Branch 4 gets its own website: branch 5 is left without the curated brands
      await db.prepare(`UPDATE stores SET website_url = 'https://branch4.example' WHERE id = 4`).run();
      await rankPendingBrands(env);
      expect((await leadRows(db)).map((r: any) => [r.brand_id, r.good_store_count])).toEqual([[20, 0], [21, 1]]);

      // Back on the chain's website, then closed: the same for the branch left behind
      await db.prepare(`UPDATE stores SET website_url = 'https://www.chain.example/' WHERE id = 4`).run();
      await rankPendingBrands(env);
      expect((await leadRows(db)).map((r: any) => [r.brand_id, r.good_store_count])).toEqual([[20, 1], [21, 1]]);
      await db.prepare(`DELETE FROM stores WHERE id = 4`).run();
      await rankPendingBrands(env);
      expect((await leadRows(db)).map((r: any) => [r.brand_id, r.good_store_count])).toEqual([[20, 0], [21, 1]]);
    });

    it('runs a full ranking first after the change notes start, and on request', async () => {
      const { db, env } = freshEnv();
      await seed(db);
      await pending(db, 10, 'Lonely Label', [3]);
      // As after migration 0020: a ranking ran, but no full one since the notes started
      await db.prepare(`INSERT INTO lead_rankings (id, ranked_at) VALUES (1, '2026-12-18 04:00:00')`).run();
      await db.prepare(`DELETE FROM lead_dirty_brands`).run();
      expect(await rankPendingBrands(env)).toEqual({ full: true });
      expect(await leadRows(db)).toEqual([
        { brand_id: 10, store_count: 1, good_store_count: 0, us_store_count: 1, store_names: 'General Store' },
      ]);
      expect(await rankPendingBrands(env)).toEqual({ full: false });
      expect(await rankPendingBrands(env, { full: true })).toEqual({ full: true });
      expect(await db.prepare(`SELECT full_ranked_at IS NOT NULL AS ok FROM lead_rankings`).first('ok')).toBe(1);
    });

    it('reads only by index: no pass over every brand, store or link', async () => {
      // What D1 reads follows the plan: a SCAN of brands, stores or brand_stores reads every
      // row, a SEARCH only the rows it needs. The notes and the query's own working tables are
      // the only things the nightly ranking may scan.
      const { db, env } = freshEnv();
      await db.prepare(`INSERT INTO lead_rankings (id, ranked_at, full_ranked_at) VALUES (1, 'x', 'x')`).run();
      const prepare = vi.spyOn(db, 'prepare');
      await rankPendingBrands(env);
      const statements = prepare.mock.calls.map(([sql]) => String(sql)).filter((sql) => /lead_dirty|brand_leads/.test(sql));
      expect(statements.length).toBeGreaterThan(2);
      for (const sql of statements) {
        const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>()).results.map((r) => r.detail);
        expect(plan.filter((d) => /^SCAN (brands|stores|brand_stores|brand_leads)\b|^SCAN (b|s|p|bs|cl|cb)$/.test(d)), sql).toEqual([]);
      }
    });
  });

  it('puts strong and some leads at US shops first, in the list and the research queue', async () => {
    const { db, env } = freshEnv();
    await seed(db);
    // A Japanese shop that carries the curated brands too
    await db.prepare(`INSERT INTO stores (id, name, slug, country) VALUES (4, 'Tokyo Shop', 'tokyo', 'JP'), (5, 'Osaka Shop', 'osaka', 'JP')`).run();
    for (const store of [4, 5]) for (const brand of [1, 2, 3]) {
      await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (?, ?)`).bind(brand, store).run();
    }
    await pending(db, 10, 'Japan Only', [4, 5]);   // strong, no US shop
    await pending(db, 11, 'US Some', [1]);          // some, one US shop
    await pending(db, 12, 'US Weak', [3]);          // weak, at a US shop
    await rankPendingBrands(env);
    const leads = await loadPendingLeads(env);
    expect(leads.map((l) => [l.name, l.lead.level, l.us_store_count])).toEqual([
      ['US Some', 'some', 1], ['Japan Only', 'strong', 0], ['US Weak', 'weak', 1],
    ]);
    expect((await queueBrandResearch(env, 1)).names).toEqual(['US Some']);
  });

  it('rejects only names that are still set aside', async () => {
    const { db, env } = freshEnv();
    await pending(db, 12, 'Gift Card', []);
    await pending(db, 15, 'Real Brand', []);
    expect(await rejectSetAside(env, [12, 15])).toBe(1);
    expect(await rejectSetAside(env, [])).toBe(0);
    expect(await row(db, 12)).toMatchObject({ review_status: 'rejected', review_note: 'Set aside in review: A store page or service, not a brand' });
    expect(await row(db, 15)).toMatchObject({ review_status: 'pending' });
  });
});

describe('fit score bands', () => {
  async function discovered() {
    const { db } = freshEnv();
    await pending(db, 2, 'Some Label', []);
    return { db, env: { DB: db } as any, brand: await row(db, 2) };
  }

  it('publishes at 75 and up, marking it as published automatically', async () => {
    const { db, env, brand } = await discovered();
    expect((await applyEnrichment(env, brand, { is_brand: true, fit_score: 75, fit_reason: 'Made in Okayama' })).outcome).toBe('published');
    const b = await row(db, 2);
    expect(b).toMatchObject({ review_status: null, active: 1, fit_score: 75, review_note: 'Made in Okayama' });
    expect(b.auto_published_at).toBeTruthy();
  });

  it('holds 40 to 74 as a close call', async () => {
    const { db, env, brand } = await discovered();
    expect(await applyEnrichment(env, brand, { is_brand: true, fit_score: 40, fit_reason: 'Thin evidence' }))
      .toEqual({ outcome: 'held', detail: 'close call (score 40), waiting for review' });
    expect(await row(db, 2)).toMatchObject({ review_status: 'pending', active: 0, fit_score: 40, review_note: 'Thin evidence' });
  });

  it('rejects under 40 with the score kept', async () => {
    const { db, env, brand } = await discovered();
    expect((await applyEnrichment(env, brand, { is_brand: true, fit_score: 39, fit_reason: 'Mall brand' })).outcome).toBe('rejected');
    expect(await row(db, 2)).toMatchObject({ review_status: 'rejected', fit_score: 39, review_note: "Doesn't fit: Mall brand" });
  });

  it('holds a brand research could not score, if it found anything', async () => {
    const { db, env, brand } = await discovered();
    expect(await applyEnrichment(env, brand, { is_brand: true, website_url: 'https://label.example' }))
      .toEqual({ outcome: 'held', detail: 'close call (no score), waiting for review' });
    expect(await getCloseCallBrands(makeContext(db))).toMatchObject([{ id: 2, fit_score: null, website_url: 'https://label.example' }]);
  });

  it('reads the score, a string score, or an older fits answer', () => {
    expect(fitScore({ fit_score: 81.6 })).toBe(82);
    expect(fitScore({ fit_score: '55' })).toBe(55);
    expect(fitScore({ fit_score: 140 })).toBe(100);
    expect(fitScore({ fit_score: 70, fits: false })).toBe(70);
    expect(fitScore({ fits: true })).toBe(100);
    expect(fitScore({ fits: false })).toBe(0);
    expect(fitScore({ fit_score: 'high' })).toBeNull();
    expect(fitScore({})).toBeNull();
  });
});

describe('close calls in the db', () => {
  it('lists close calls best first and publishes or rejects them', async () => {
    const { db } = freshEnv();
    const ctx = makeContext(db);
    await seed(db);
    await pending(db, 20, 'Fifty', [1]);
    await pending(db, 21, 'Seventy', [1, 2]);
    await pending(db, 22, 'Empty Answer', []);
    await db.prepare(`UPDATE brands SET fit_score = 50, review_note = 'Unsure', enriched_at = datetime('now') WHERE id = 20`).run();
    await db.prepare(`UPDATE brands SET fit_score = 70, enriched_at = datetime('now') WHERE id = 21`).run();
    await db.prepare(`UPDATE brands SET enriched_at = datetime('now') WHERE id = 22`).run();

    expect((await getCloseCallBrands(ctx)).map((b) => [b.name, b.fit_score, b.store_count])).toEqual([['Seventy', 70, 2], ['Fifty', 50, 1]]);
    expect(await countCloseCallBrands(ctx)).toBe(2);

    // Once ranked, close calls at US shops come first: Fifty's shop is in the US, Seventy's are not
    await db.prepare(`UPDATE stores SET country = 'JP' WHERE id = 2`).run();
    await db.prepare(`DELETE FROM brand_stores WHERE brand_id = 21 AND store_id = 1`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (21, 3)`).run();
    await db.prepare(`UPDATE stores SET country = 'JP' WHERE id = 3`).run();
    await rankPendingBrands({ DB: db });
    expect((await getCloseCallBrands(ctx)).map((b) => [b.name, b.us_store_count])).toEqual([['Fifty', 1], ['Seventy', 0]]);

    await publishPendingBrand(ctx, 21);
    await rejectBrandInReview(ctx, 20);
    expect(await row(db, 21)).toMatchObject({ review_status: null, active: 1, include_in_global: 1, auto_published_at: null });
    expect(await row(db, 20)).toMatchObject({ review_status: 'rejected', active: 0, review_note: 'Rejected in review (research said: Unsure)' });
    // A curated brand can't be rejected from the review page
    await rejectBrandInReview(ctx, 1);
    expect(await row(db, 1)).toMatchObject({ review_status: null, active: 1 });
  });

  it('lists recent automatic publishes and can unpublish one', async () => {
    const { db } = freshEnv();
    const ctx = makeContext(db);
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, fit_score, auto_published_at) VALUES
      (1, 'New', 'new', '[]', 88, datetime('now')), (2, 'Old', 'old', '[]', 90, datetime('now', '-30 days'))`).run();
    expect((await getAutoPublishedBrands(ctx)).map((b) => b.name)).toEqual(['New']);
    await rejectBrandInReview(ctx, 1);
    expect(await row(db, 1)).toMatchObject({ review_status: 'rejected', active: 0, review_note: 'Rejected in review' });
    expect(await getAutoPublishedBrands(ctx)).toEqual([]);
    // Publishing it again by hand doesn't put it back on the automatic list
    await publishRejectedBrand(ctx, 1);
    expect(await row(db, 1)).toMatchObject({ review_status: null, active: 1, auto_published_at: null });
    expect(await getAutoPublishedBrands(ctx)).toEqual([]);
  });
});

describe('store website suggestions', () => {
  it('matches domains that carry the store name', () => {
    expect(websiteMatchesName('Standard & Strange', 'https://standardandstrange.com')).toBe(true);
    expect(websiteMatchesName('FERA Columbus', 'https://www.fera.co/')).toBe(true);
    expect(websiteMatchesName('Independence', 'https://independence-chicago.com/shop')).toBe(true);
    expect(websiteMatchesName('The Clutch Café', 'https://clutchcafe.com')).toBe(true);
    expect(websiteMatchesName('Milworks', 'https://some-directory.com/milworks')).toBe(false);
    expect(websiteMatchesName('A Shop', 'https://a.com')).toBe(false);
    expect(websiteMatchesName('Anything', 'not a url')).toBe(false);
  });

  it('keeps the search confidence', () => {
    expect(parseWebsiteAnswerDetail('{"url": "https://s.example", "confidence": "high"}')).toEqual({ url: 'https://s.example', confidence: 'high' });
    expect(parseWebsiteAnswerDetail('{"url": "https://s.example"}')).toEqual({ url: 'https://s.example', confidence: 'medium' });
    expect(parseWebsiteAnswerDetail('{"url": "https://s.example", "confidence": "low"}')).toEqual({ url: null, confidence: null });
    expect(parseWebsiteAnswerDetail('{"url": "https://instagram.com/s", "confidence": "high"}')).toEqual({ url: null, confidence: null });
    expect(parseWebsiteAnswerDetail('nope {')).toEqual({ url: null, confidence: null });
    expect(parseWebsiteAnswerDetail('{broken}')).toEqual({ url: null, confidence: null });
  });

  it('saves where a suggestion came from and clears it on dismiss', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, city) VALUES (1, 'Son of a Stag', 'stag', 'London')`).run();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('nominatim')
      ? Response.json([]) : claudeText('{"url": "https://sonofastag.com", "confidence": "high"}')));
    await findStoreWebsite({ id: 1, name: 'Son of a Stag', address: null, city: 'London', state_region: null, country: 'GB' }, env, async () => {});

    const ctx = makeContext(db);
    expect(await getWebsiteSuggestions(ctx)).toMatchObject([
      { id: 1, suggested_website_url: 'https://sonofastag.com', source: 'ai', confidence: 'high', brand_count: 0, brand_names: null },
    ]);
    // Names only the curated brands the shop carries, and counts every brand
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'orSlow', 'orslow', '[]')`).run();
    await pending(db, 10, 'Pending Label', [1]);
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (1, 1)`).run();
    expect(await getWebsiteSuggestions(ctx)).toMatchObject([{ id: 1, brand_count: 2, brand_names: 'orSlow' }]);
    await dismissSuggestedWebsite(ctx, 1);
    expect(await db.prepare(`SELECT suggested_website_url, suggested_website_source, suggested_website_confidence FROM stores`).first())
      .toEqual({ suggested_website_url: null, suggested_website_source: null, suggested_website_confidence: null });
  });
});

describe('review page', () => {
  async function adminRequest(body?: FormData) {
    return new Request('http://localhost/admin/review', {
      method: body ? 'POST' : 'GET', body, headers: { 'CF-Access-Jwt-Assertion': await signAccessJwt() },
    });
  }
  const form = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };

  it('shows close calls, leads, set-aside names and sorted website suggestions', async () => {
    const { db, env } = freshEnv();
    await seed(db);
    await pending(db, 10, 'Anatomica', [1, 2]);
    await pending(db, 11, 'Gift Card', [1]);
    await pending(db, 12, 'Held', [1]);
    await db.prepare(`UPDATE brands SET fit_score = 55, enriched_at = datetime('now') WHERE id = 12`).run();
    await db.prepare(`UPDATE stores SET suggested_website_url = 'https://elsewhere.example' WHERE id = 3`).run();
    await db.prepare(`UPDATE stores SET suggested_website_url = 'https://goodshop.com', suggested_website_source = 'osm' WHERE id = 1`).run();
    await db.prepare(`UPDATE stores SET suggested_website_url = 'https://fineshop.com', suggested_website_source = 'ai', suggested_website_confidence = 'medium' WHERE id = 2`).run();

    const { loader } = await import('~/routes/_admin.admin.review');
    const data = await loader(routeArgs({ request: await adminRequest(), context: makeContext(db, 'test', ACCESS_ENV), params: {} })) as any;
    expect(data.closeCalls.map((b: any) => b.name)).toEqual(['Held']);
    expect(data.waiting.map((b: any) => [b.name, b.lead.level])).toEqual([['Anatomica', 'strong']]);
    expect(data.setAside).toMatchObject([{ name: 'Gift Card', reason: 'A store page or service, not a brand' }]);
    expect(data.websites.map((s: any) => [s.name, s.match])).toEqual([
      ['Good Shop', 'strong'], ['Fine Shop', 'name'], ['General Store', 'unsure'],
    ]);
    expect(data.bands).toEqual({ publishAt: 75, rejectBelow: 40 });
    expect(data.researchDaily).toBe(10);
    void env;
  });

  it('accepts strong website matches, rejects set-aside names and queues research', async () => {
    const { db, env, queue } = freshEnv();
    await seed(db);
    await pending(db, 10, 'Anatomica', [1, 2]);
    await pending(db, 11, 'Gift Card', [1]);
    await pending(db, 12, 'Held', [1]);
    await db.prepare(`UPDATE brands SET fit_score = 55, enriched_at = datetime('now') WHERE id = 12`).run();
    await db.prepare(`UPDATE stores SET suggested_website_url = 'https://goodshop.com', suggested_website_source = 'osm' WHERE id = 1`).run();
    await db.prepare(`UPDATE stores SET suggested_website_url = 'https://elsewhere.example', suggested_website_source = 'osm' WHERE id = 3`).run();
    const { action } = await import('~/routes/_admin.admin.review');
    const ctx = (await import('../mocks/context')).contextWithEnv(env);
    const run = async (fields: Record<string, string>) => action(routeArgs({ request: await adminRequest(form(fields)), context: ctx, params: {} })) as any;

    expect((await run({ _action: 'accept_strong_websites' })).message).toBe('Accepted 1 website; their stores are scraped for brands on the next run.');
    expect(await db.prepare(`SELECT id, website_url FROM stores WHERE website_url IS NOT NULL`).all().then((r) => r.results)).toEqual([{ id: 1, website_url: 'https://goodshop.com' }]);

    expect((await run({ _action: 'reject_set_aside' })).message).toContain('Rejected 1 set-aside name.');
    expect((await row(db, 11)).review_status).toBe('rejected');

    expect((await run({ _action: 'queue_research' })).message).toMatch(/^Researching 1: Anatomica\./);
    expect(queue.sendBatch).toHaveBeenCalledWith([{ body: { kind: 'maintenance', task: 'research_brands', id: 10 } }]);

    await run({ _action: 'publish_pending', id: '12' });
    expect((await row(db, 12)).review_status).toBeNull();
    await run({ _action: 'reject_pending', id: '10' });
    expect((await row(db, 10)).review_status).toBe('rejected');
    expect((await run({ _action: 'queue_research' })).message).toBe('Nothing left to research.');
  });

  it('ranks leads again on request', async () => {
    const { db, env } = freshEnv();
    await seed(db);
    await pending(db, 10, 'Anatomica', [1, 2]);
    await rankPendingBrands(env);
    await pending(db, 11, 'Newcomer', [1, 2]);
    const { action, loader } = await import('~/routes/_admin.admin.review');
    const ctx = (await import('../mocks/context')).contextWithEnv(env);
    const load = async () => loader(routeArgs({ request: await adminRequest(), context: ctx, params: {} })) as any;
    expect(await load()).toMatchObject({ waitingCount: 2, unranked: 1, researchable: 1 });
    expect((await load()).waiting.map((b: any) => [b.name, b.ranked])).toEqual([['Anatomica', true], ['Newcomer', false]]);
    expect(await action(routeArgs({ request: await adminRequest(form({ _action: 'rank_leads' })), context: ctx, params: {} })))
      .toEqual({ ok: true, message: 'Ranked every waiting brand again.' });
    expect(await load()).toMatchObject({ waitingCount: 2, unranked: 0, researchable: 2, strongLeads: 2 });
  });

  it('researches one brand on demand and reports a close call', async () => {
    const { db, env } = freshEnv();
    await pending(db, 10, 'Anatomica', []);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('wikidata')
      ? Response.json({ search: [] }) : claudeText('{"is_brand": true, "fit_score": 60, "fit_reason": "Unsure"}')));
    const { action } = await import('~/routes/_admin.admin.review');
    const ctx = (await import('../mocks/context')).contextWithEnv(env);
    const r = await action(routeArgs({ request: await adminRequest(form({ _action: 'research_brand', id: '10' })), context: ctx, params: {} }));
    expect(r).toEqual({ ok: true, message: 'Anatomica: close call (close call (score 60), waiting for review)' });
  });
});
