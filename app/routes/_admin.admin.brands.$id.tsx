import { redirect, Form, Link, useLoaderData, useActionData } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import {
  getBrandById,
  updateBrand,
  deleteBrand,
  getLinkedStoresForBrand,
  searchStoresToLink,
  BRAND_LINKED_STORES_PAGE_SIZE,
  linkBrandStore,
  unlinkBrandStore,
  setBrandStoreRelationship,
  setBrandStoreMainline,
  addBrandStoreCollab,
  removeBrandStoreCollab,
} from "~/lib/db.server";
import { parseTags } from "~/lib/types";
import { queueBrandScrapes } from "../../worker/scrape-queue";
import { enrichBrand } from "../../worker/brand-enrich";
import { getEnv } from "~/load-context";

export const meta: MetaFunction<typeof loader> = ({ loaderData }) => [
  { title: loaderData ? `Edit ${loaderData.brand.name} — Admin` : "Edit Brand — Admin" },
];

export async function loader({ params, request, url, context }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const id = Number(params.id);
  const q = url.searchParams.get("q") ?? "";
  const page = Math.max(1, Math.floor(Number(url.searchParams.get("page"))) || 1);

  const [brand, linked, matches] = await Promise.all([
    getBrandById(context, id),
    getLinkedStoresForBrand(context, id, page),
    searchStoresToLink(context, id, q),
  ]);
  if (!brand) throw new Response("Not Found", { status: 404 });

  const pageCount = Math.max(1, Math.ceil(linked.total / BRAND_LINKED_STORES_PAGE_SIZE));
  return {
    brand, q, matches, page, pageCount,
    linkedStores: linked.stores, linkedTotal: linked.total,
  };
}

export async function action({ params, request, url, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const id = Number(params.id);
  const form = await request.formData();
  const _action = form.get("_action");

  if (_action === "delete") {
    await deleteBrand(context, id);
    return redirect("/admin/brands");
  }

  if (_action === "link") {
    await linkBrandStore(context, id, Number(form.get("store_id")));
    return redirect(`/admin/brands/${id}${url.search}`);
  }

  if (_action === "unlink") {
    await unlinkBrandStore(context, id, Number(form.get("store_id")));
    return redirect(`/admin/brands/${id}${url.search}`);
  }

  if (_action === "set_relationship") {
    const relationship = form.get("relationship") === "own" ? "own" : "stockist";
    await setBrandStoreRelationship(context, id, Number(form.get("store_id")), relationship);
    return redirect(`/admin/brands/${id}${url.search}`);
  }

  if (_action === "set_mainline") {
    await setBrandStoreMainline(context, id, Number(form.get("store_id")), form.get("mainline") === "1");
    return redirect(`/admin/brands/${id}${new URL(request.url).search}`);
  }

  if (_action === "add_collab") {
    await addBrandStoreCollab(context, id, Number(form.get("store_id")),
      String(form.get("partner_name") ?? ""), form.get("store_exclusive") === "1");
    return redirect(`/admin/brands/${id}${new URL(request.url).search}`);
  }

  if (_action === "remove_collab") {
    await removeBrandStoreCollab(context, id, Number(form.get("collab_id")));
    return redirect(`/admin/brands/${id}${new URL(request.url).search}`);
  }

  if (_action === "scrape") {
    const brand = await getBrandById(context, id);
    if (!brand) throw new Response("Not Found", { status: 404 });
    // Sent to the scrape queue, so it runs whether or not this page stays open
    const { queued } = await queueBrandScrapes(getEnv(context), [brand]);
    return { scrapeQueued: queued > 0 };
  }

  if (_action === "enrich") {
    const brand = await getBrandById(context, id);
    if (!brand) throw new Response("Not Found", { status: 404 });
    try {
      const r = await enrichBrand(brand, getEnv(context));
      if (r.outcome === "merged") return redirect("/admin/brands");
      return { enriched: `${r.outcome}: ${r.detail}` };
    } catch (err) {
      return { enriched: `failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // The edit form posts no _action. Anything else is a renamed or unknown action, and
  // falling through to the update would overwrite the brand with an empty form.
  if (_action !== null) throw new Response("Bad Request", { status: 400 });
  const name = String(form.get("name") ?? "").trim();
  if (!name) return { error: "Name is required." };

  // Update
  const tagsRaw = String(form.get("tags") ?? "");
  const tags = JSON.stringify(
    tagsRaw.split(",").map((t) => t.trim()).filter(Boolean)
  );
  const include_in_global = form.get("include_in_global") === "1" ? 1 : 0;

  await updateBrand(context, id, {
    name,
    website_url: String(form.get("website_url") || "") || undefined,
    store_locator_url: String(form.get("store_locator_url") || "") || undefined,
    instagram_url: String(form.get("instagram_url") || "") || undefined,
    scrape_strategy: (form.get("scrape_strategy") as any) ?? "manual",
    sustainability_notes: String(form.get("sustainability_notes") || "") || undefined,
    tags,
    active: form.get("active") === "1" ? 1 : 0,
    include_in_global,
  });

  return { ok: true };
}

export default function EditBrandPage() {
  const { brand, q, matches, page, pageCount, linkedStores, linkedTotal } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const pageHref = (p: number) => `?${new URLSearchParams({ ...(q ? { q } : {}), page: String(p) })}`;
  const parsedTags = parseTags(brand.tags);

  return (
    <div>
      <div style={{ marginBottom: "1.5rem" }}>
        <Link to="/admin/brands" style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
          ← Back to brands
        </Link>
      </div>
      <h1 style={{ marginBottom: "0.5rem" }}>{brand.name}</h1>
      <p className="mono" style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "2rem" }}>
        {brand.active === 1 ? (
          <Link to={`/brands/${brand.slug}`}>/brands/{brand.slug} — view on site →</Link>
        ) : (
          <>/brands/{brand.slug} (inactive, not on site)</>
        )}
      </p>

      {"ok" in (actionData ?? {}) && (
        <p style={{ color: "var(--success)", marginBottom: "1rem" }}>Saved.</p>
      )}
      {actionData && "error" in actionData && (
        <p style={{ color: "var(--danger)", marginBottom: "1rem" }}>{actionData.error}</p>
      )}
      {brand.review_note && (
        <p style={{ fontSize: "0.85rem", color: brand.review_status === "rejected" ? "var(--danger)" : "var(--text-muted)", marginBottom: "1rem" }}>
          {brand.review_status === "rejected" ? "Auto-rejected" : "Found on a store site"}: {brand.review_note}
        </p>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "3rem", alignItems: "start" }}>
        <div>
        <Form method="post" className="admin-form">
          <div className="form-field">
            <label htmlFor="name">Name *</label>
            <input id="name" name="name" type="text" className="input" defaultValue={brand.name} required />
          </div>

          <div className="form-field">
            <label htmlFor="website_url">Website URL</label>
            <input id="website_url" name="website_url" type="url" className="input" defaultValue={brand.website_url ?? ""} />
          </div>

          <div className="form-field">
            <label htmlFor="store_locator_url">Store Locator URL</label>
            <input id="store_locator_url" name="store_locator_url" type="url" className="input" defaultValue={brand.store_locator_url ?? ""} />
          </div>

          <div className="form-field">
            <label htmlFor="instagram_url">Instagram URL</label>
            <input id="instagram_url" name="instagram_url" type="url" className="input" defaultValue={brand.instagram_url ?? ""} />
          </div>

          <div className="form-field">
            <label htmlFor="scrape_strategy">Scrape Strategy</label>
            <select id="scrape_strategy" name="scrape_strategy" className="input" defaultValue={brand.scrape_strategy}>
              <option value="manual">Manual</option>
              <option value="html_static">HTML Static</option>
              <option value="stockist_api">Stockist API</option>
            </select>
          </div>

          <div className="form-field">
            <label htmlFor="sustainability_notes">Sustainability Notes</label>
            <textarea id="sustainability_notes" name="sustainability_notes" className="input" rows={4} defaultValue={brand.sustainability_notes ?? ""} />
          </div>

          <div className="form-field">
            <label htmlFor="tags">Tags (comma-separated)</label>
            <input id="tags" name="tags" type="text" className="input" defaultValue={parsedTags.join(", ")} />
          </div>

          <div className="form-field">
            <label>
              <input type="checkbox" name="active" value="1" defaultChecked={brand.active === 1} />
              {" "}Active
            </label>
          </div>

          <div className="form-field">
            <label className="admin-checkbox">
              <input type="checkbox" name="include_in_global" value="1"
                defaultChecked={brand.include_in_global === 1} />
              {" "}Include in "Run All Scrapers"
            </label>
          </div>

          <div style={{ display: "flex", gap: "1rem", marginTop: "1.5rem" }}>
            <button type="submit" className="btn">Save Changes</button>
          </div>
        </Form>

        <div style={{ marginTop: "1rem" }}>
          <Form method="post">
            <input type="hidden" name="_action" value="enrich" />
            <button type="submit" className="btn btn--outline btn--small">Fill in from web</button>
          </Form>
          <small style={{ color: "var(--text-muted)", display: "block", marginTop: "0.25rem" }}>
            Searches for the website, Instagram, store locator, description and tags. Only empty fields are filled.
          </small>
          {actionData && "enriched" in actionData && (
            <p style={{ marginTop: "0.5rem", fontFamily: "var(--font-mono)", fontSize: "0.8rem" }}>{actionData.enriched}</p>
          )}
        </div>

        {brand.scrape_strategy !== "manual" && (
          <div style={{ marginTop: "1rem" }}>
            <Form method="post">
              <input type="hidden" name="_action" value="scrape" />
              <button type="submit" className="btn btn--outline btn--small">
                Scrape Now
              </button>
            </Form>
            {actionData && "scrapeQueued" in actionData && (
              <p style={{ marginTop: "0.5rem", fontFamily: "var(--font-mono)", fontSize: "0.8rem", color: "var(--success)" }}>
                {actionData.scrapeQueued
                  ? "Scrape queued; it runs in the background, so you can leave this page."
                  : "A scrape for this brand is already queued or running."}{" "}
                <Link to="/admin/logs">Check logs →</Link>
              </p>
            )}
          </div>
        )}
        </div>

        <div>
          <h3 style={{ marginBottom: "1rem" }}>
            Linked Stores <span style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>({linkedTotal})</span>
          </h3>
          <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", marginBottom: "1.5rem" }}>
            {linkedStores.map((store) => (
              <div key={store.id} style={{ padding: "0.5rem 0", borderBottom: "1px solid var(--line)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontSize: "0.9rem" }}>
                  {store.name}
                  <span style={{ color: "var(--text-muted)", fontSize: "0.75rem", marginLeft: "0.5rem" }}>
                    {[store.city, store.region_label ?? store.state_region].filter(Boolean).join(", ")}
                  </span>
                  {store.relationship === "own" && (
                    <span className="badge badge--manual" style={{ marginLeft: "0.5rem" }}>Brand store</span>
                  )}
                  {store.mainline === 0 && (
                    <span className="badge badge--skipped" style={{ marginLeft: "0.5rem" }}>Collabs only</span>
                  )}
                </span>
                <span style={{ display: "flex", gap: "0.5rem" }}>
                <Form method="post" style={{ display: "inline" }}>
                  <input type="hidden" name="_action" value="set_mainline" />
                  <input type="hidden" name="store_id" value={store.id} />
                  <input type="hidden" name="mainline" value={store.mainline === 0 ? "1" : "0"} />
                  <button type="submit" className="btn btn--outline btn--small">
                    {store.mainline === 0 ? "Mark main line" : "Mark collabs only"}
                  </button>
                </Form>
                <Form method="post" style={{ display: "inline" }}>
                  <input type="hidden" name="_action" value="set_relationship" />
                  <input type="hidden" name="store_id" value={store.id} />
                  <input type="hidden" name="relationship" value={store.relationship === "own" ? "stockist" : "own"} />
                  <button type="submit" className="btn btn--outline btn--small">
                    {store.relationship === "own" ? "Mark stockist" : "Mark brand store"}
                  </button>
                </Form>
                <Form method="post" style={{ display: "inline" }}>
                  <input type="hidden" name="_action" value="unlink" />
                  <input type="hidden" name="store_id" value={store.id} />
                  <button type="submit" className="btn btn--outline btn--small" style={{ color: "var(--danger)" }}>
                    Remove
                  </button>
                </Form>
                </span>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "0.4rem", alignItems: "center", marginTop: "0.4rem", fontSize: "0.75rem" }}>
                {store.collabs.map((c) => (
                  <Form key={c.id} method="post" className="tag" style={{ display: "inline-flex", gap: "0.35rem", alignItems: "center" }}
                    title={c.source_label ?? undefined}>
                    <input type="hidden" name="_action" value="remove_collab" />
                    <input type="hidden" name="collab_id" value={c.id} />
                    {c.store_exclusive ? "store exclusive" : `x ${c.partner_name}`}
                    {!c.store_exclusive && c.partner_brand_id == null && <span style={{ opacity: 0.6 }}>(untracked)</span>}
                    <button type="submit" aria-label={`Remove collab with ${c.partner_name}`}
                      style={{ background: "none", border: 0, color: "var(--danger)", cursor: "pointer", padding: 0 }}>×</button>
                  </Form>
                ))}
                <Form method="post" style={{ display: "inline-flex", gap: "0.35rem", alignItems: "center" }}>
                  <input type="hidden" name="_action" value="add_collab" />
                  <input type="hidden" name="store_id" value={store.id} />
                  <input name="partner_name" placeholder="Collab partner" className="input" style={{ width: "10rem", padding: "0.2rem 0.4rem", fontSize: "0.75rem" }} />
                  <label style={{ display: "inline-flex", gap: "0.2rem", alignItems: "center" }}>
                    <input type="checkbox" name="store_exclusive" value="1" /> store exclusive
                  </label>
                  <button type="submit" className="btn btn--outline btn--small">Add collab</button>
                </Form>
              </div>
              </div>
            ))}
            {linkedTotal === 0 && (
              <p style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>No stores linked yet.</p>
            )}
            {pageCount > 1 && (
              <div style={{ display: "flex", gap: "1rem", alignItems: "center", marginTop: "0.5rem" }}>
                {page > 1 ? <Link to={pageHref(page - 1)} className="admin-link">← Prev</Link> : <span />}
                <span style={{ fontSize: "0.85rem" }}>Page {page} of {pageCount}</span>
                {page < pageCount && <Link to={pageHref(page + 1)} className="admin-link">Next →</Link>}
              </div>
            )}
          </div>

          <h4 style={{ marginBottom: "0.75rem", fontSize: "0.8rem", fontFamily: "var(--font-mono)", textTransform: "uppercase", letterSpacing: "0.08em", color: "var(--text-muted)" }}>
            Add a store
          </h4>
          <Form method="get" style={{ display: "flex", gap: "0.5rem", marginBottom: "0.75rem" }}>
            <input type="search" name="q" defaultValue={q} placeholder="Search stores by name or city" className="input" style={{ flex: 1 }} />
            <button type="submit" className="btn btn--outline">Search</button>
          </Form>
          {q && (
            <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
              {matches.map((s) => (
                <div key={s.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "0.5rem 0", borderBottom: "1px solid var(--line)" }}>
                  <span style={{ fontSize: "0.9rem" }}>
                    {s.name}
                    <span style={{ color: "var(--text-muted)", fontSize: "0.75rem", marginLeft: "0.5rem" }}>
                      {[s.city, s.region_label ?? s.state_region].filter(Boolean).join(", ")}
                    </span>
                  </span>
                  <Form method="post" style={{ display: "inline" }}>
                    <input type="hidden" name="_action" value="link" />
                    <input type="hidden" name="store_id" value={s.id} />
                    <button type="submit" className="btn btn--small">Link</button>
                  </Form>
                </div>
              ))}
              {matches.length === 0 && (
                <p style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>
                  No unlinked stores match “{q}”. <Link to="/admin/stores/new" className="admin-link">Create a store →</Link>
                </p>
              )}
            </div>
          )}

          <div style={{ marginTop: "3rem", paddingTop: "1.5rem", borderTop: "1px solid var(--line)" }}>
            <h4 style={{ marginBottom: "0.75rem", color: "var(--danger)" }}>Danger Zone</h4>
            <Form method="post" onSubmit={(e) => { if (!confirm("Deactivate this brand?")) e.preventDefault(); }}>
              <input type="hidden" name="_action" value="delete" />
              <button type="submit" className="btn btn--outline" style={{ color: "var(--danger)", borderColor: "var(--danger)" }}>
                Deactivate Brand
              </button>
            </Form>
          </div>
        </div>
      </div>
    </div>
  );
}
