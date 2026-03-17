/**
 * Brandmap Scraper
 * Supports three strategies per brand:
 *   html_static  — fetch URL, pass HTML to Claude, extract structured JSON
 *   stockist_api — hit a known JSON endpoint directly (e.g. Stockist.app for Naked & Famous)
 *   manual       — skip, admin manages data
 */
export async function runAllScrapers(env) {
    const brands = await env.DB.prepare(`SELECT id, name, slug, store_locator_url, scrape_strategy
     FROM brands WHERE active = 1 AND scrape_strategy != 'manual' AND include_in_global = 1`).all();
    for (const brand of brands.results) {
        await scrapeBrand(brand, env);
        // Rate limit: 2s between brands
        await sleep(2000);
    }
}
export async function scrapeBrand(brand, env) {
    const startTime = Date.now();
    let storesFound = 0;
    let storesAdded = 0;
    try {
        if (!brand.store_locator_url) {
            await logScrape(env, brand.id, "skipped", 0, 0, "No store locator URL");
            return;
        }
        let stores = [];
        if (brand.scrape_strategy === "stockist_api") {
            stores = await scrapeStockistApi(brand, env);
        }
        else if (brand.scrape_strategy === "html_static") {
            stores = await scrapeHtmlStatic(brand, env);
        }
        storesFound = stores.length;
        for (const store of stores) {
            const added = await upsertStore(env, brand.id, store);
            if (added)
                storesAdded++;
        }
        await env.DB.prepare(`UPDATE brands SET last_scraped_at = datetime('now') WHERE id = ?`).bind(brand.id).run();
        await logScrape(env, brand.id, "success", storesFound, storesAdded, `Completed in ${Date.now() - startTime}ms`);
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await logScrape(env, brand.id, "error", storesFound, storesAdded, msg);
    }
}
// ─────────────────────────────────────────────────────────────
// STRATEGY: Stockist.app JSON API (Naked & Famous)
// ─────────────────────────────────────────────────────────────
async function scrapeStockistApi(brand, env) {
    // Stockist.app exposes a public JSON endpoint for each store
    // The key is derived from their embed script tag
    const stockistKey = getStockistKey(brand.slug);
    if (!stockistKey)
        throw new Error("No Stockist.app key configured for this brand");
    const url = `https://stockist.co/api/v1/${stockistKey}/locations/all`;
    const res = await fetch(url, {
        headers: { "User-Agent": "Brandmap/1.0 (store locator aggregator)" }
    });
    if (!res.ok)
        throw new Error(`Stockist API returned ${res.status}`);
    const data = await res.json();
    return data.map((loc) => ({
        name: loc.name || "",
        address: loc.address_1 || "",
        city: loc.city || "",
        state_region: loc.state || loc.province || "",
        country: loc.country || "US",
        postal_code: loc.zip || "",
        lat: loc.latitude ? parseFloat(loc.latitude) : undefined,
        lng: loc.longitude ? parseFloat(loc.longitude) : undefined,
        website_url: loc.url || undefined,
        phone: loc.phone || undefined,
    })).filter((s) => s.name);
}
// Map brand slugs to their Stockist.app keys
// Find these in the page source: stockist.co/api/v1/{KEY}/...
function getStockistKey(slug) {
    const keys = {
        "naked-and-famous": "map_9q964243",
    };
    return keys[slug] ?? null;
}
// ─────────────────────────────────────────────────────────────
// STRATEGY: HTML Static → Claude extraction
// ─────────────────────────────────────────────────────────────
async function scrapeHtmlStatic(brand, env) {
    const res = await fetch(brand.store_locator_url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; Brandmap/1.0)" }
    });
    if (!res.ok)
        throw new Error(`Fetch returned ${res.status}`);
    const html = await res.text();
    // Strip scripts/styles, keep text
    const cleanHtml = html
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s{2,}/g, " ")
        .trim()
        .slice(0, 12000); // Stay within Claude's context window budget
    const prompt = `You are extracting retail stockist/store data from a brand's stockist page.

The following is text content from the stockist page for the brand "${brand.name}".

Extract ALL store/retailer locations mentioned. For each, return:
- name (store name)
- city
- state_region (state abbreviation for US, province for Canada, region for others)
- country (2-letter ISO code, default "US")
- website_url (if mentioned)

Return ONLY a JSON array. No explanation, no markdown, no code fences. Example:
[{"name":"Store Name","city":"Portland","state_region":"OR","country":"US","website_url":"https://example.com"}]

If no stores are found, return an empty array: []

PAGE CONTENT:
${cleanHtml}`;
    const claudeRes = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "x-api-key": env.ANTHROPIC_API_KEY,
            "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
            model: "claude-haiku-4-5-20251001",
            max_tokens: 4096,
            messages: [{ role: "user", content: prompt }],
        }),
    });
    if (!claudeRes.ok) {
        throw new Error(`Claude API error: ${claudeRes.status}`);
    }
    const claudeData = await claudeRes.json();
    const text = claudeData.content?.[0]?.text ?? "[]";
    try {
        const parsed = JSON.parse(text.trim());
        return Array.isArray(parsed) ? parsed : [];
    }
    catch {
        throw new Error(`Failed to parse Claude response as JSON: ${text.slice(0, 200)}`);
    }
}
// ─────────────────────────────────────────────────────────────
// UPSERT store + brand_store link
// ─────────────────────────────────────────────────────────────
export async function upsertStore(env, brandId, store) {
    const slug = slugify(`${store.name}-${store.city ?? ""}`);
    // Check if store exists
    const existing = await env.DB.prepare(`SELECT id FROM stores WHERE slug = ?`).bind(slug).first();
    let storeId;
    if (existing) {
        storeId = existing.id;
    }
    else {
        const result = await env.DB.prepare(`
      INSERT INTO stores (name, slug, address, city, state_region, country, postal_code, lat, lng, website_url, phone)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(store.name, slug, store.address ?? null, store.city ?? null, store.state_region ?? null, store.country ?? "US", store.postal_code ?? null, store.lat ?? null, store.lng ?? null, store.website_url ?? null, store.phone ?? null).run();
        storeId = result.meta.last_row_id;
    }
    // Link brand <-> store (ignore if already exists)
    const link = await env.DB.prepare(`INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (?, ?, 0, 'scraped')`).bind(brandId, storeId).run();
    return (link.meta.changes ?? 0) > 0;
}
// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────
async function logScrape(env, brandId, status, found, added, message) {
    await env.DB.prepare(`
    INSERT INTO scrape_logs (brand_id, status, stores_found, stores_added, message)
    VALUES (?, ?, ?, ?, ?)
  `).bind(brandId, status, found, added, message).run();
}
export function slugify(str) {
    return str
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 80);
}
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
