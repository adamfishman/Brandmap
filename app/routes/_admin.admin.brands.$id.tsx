import { json, redirect } from "@remix-run/cloudflare";
import { Form, Link, useLoaderData, useActionData } from "@remix-run/react";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import {
  getBrandById,
  updateBrand,
  deleteBrand,
  getAllStores,
  linkBrandStore,
  unlinkBrandStore,
} from "~/lib/db.server";
import { parseTags } from "~/lib/types";
import { scrapeBrand } from "../../worker/scraper";

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? `Edit ${data.brand.name} — Admin` : "Edit Brand — Admin" },
];

export async function loader({ params, context }: LoaderFunctionArgs) {
  const id = Number(params.id);
  const [brand, stores] = await Promise.all([
    getBrandById(context, id),
    getAllStores(context),
  ]);
  if (!brand) throw new Response("Not Found", { status: 404 });

  const db = (context.cloudflare as any).env.DB as D1Database;
  const linkedRows = await db.prepare(
    `SELECT store_id FROM brand_stores WHERE brand_id = ?`
  ).bind(id).all<{ store_id: number }>();
  const linkedIds = new Set(linkedRows.results.map((r) => r.store_id));

  return json({ brand, stores, linkedIds: [...linkedIds] });
}

export async function action({ params, request, context }: ActionFunctionArgs) {
  const id = Number(params.id);
  const form = await request.formData();
  const _action = form.get("_action");

  if (_action === "delete") {
    await deleteBrand(context, id);
    return redirect("/admin/brands");
  }

  if (_action === "link") {
    await linkBrandStore(context, id, Number(form.get("store_id")));
    return redirect(`/admin/brands/${id}`);
  }

  if (_action === "unlink") {
    await unlinkBrandStore(context, id, Number(form.get("store_id")));
    return redirect(`/admin/brands/${id}`);
  }

  if (_action === "scrape") {
    const brand = await getBrandById(context, id);
    if (!brand) throw new Response("Not Found", { status: 404 });
    const env = (context.cloudflare as any).env;
    const ctx = (context.cloudflare as any).ctx as ExecutionContext;
    ctx.waitUntil(scrapeBrand({
      id: brand.id, name: brand.name, slug: brand.slug,
      store_locator_url: brand.store_locator_url,
      scrape_strategy: brand.scrape_strategy,
    }, env));
    return json({ scraped: true });
  }

  // Update
  const tagsRaw = String(form.get("tags") ?? "");
  const tags = JSON.stringify(
    tagsRaw.split(",").map((t) => t.trim()).filter(Boolean)
  );
  const include_in_global = form.get("include_in_global") === "1" ? 1 : 0;

  await updateBrand(context, id, {
    name: String(form.get("name")),
    website_url: String(form.get("website_url") || "") || undefined,
    store_locator_url: String(form.get("store_locator_url") || "") || undefined,
    instagram_url: String(form.get("instagram_url") || "") || undefined,
    scrape_strategy: (form.get("scrape_strategy") as any) ?? "manual",
    sustainability_notes: String(form.get("sustainability_notes") || "") || undefined,
    tags,
    active: form.get("active") === "1" ? 1 : 0,
    include_in_global,
  });

  return json({ ok: true });
}

export default function EditBrandPage() {
  const { brand, stores, linkedIds } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const linkedSet = new Set(linkedIds);
  const parsedTags = parseTags(brand.tags);

  return (
    <div>
      <div style={{ marginBottom: "1.5rem" }}>
        <Link to="/admin/brands" style={{ fontSize: "0.8rem", color: "var(--slate)" }}>
          ← Back to brands
        </Link>
      </div>
      <h1 style={{ marginBottom: "0.5rem" }}>{brand.name}</h1>
      <p className="mono" style={{ fontSize: "0.75rem", color: "var(--slate)", marginBottom: "2rem" }}>
        /brands/{brand.slug}
      </p>

      {"ok" in (actionData ?? {}) && (
        <p style={{ color: "var(--sage)", marginBottom: "1rem" }}>Saved.</p>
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

        {brand.scrape_strategy !== "manual" && (
          <div style={{ marginTop: "1rem" }}>
            <Form method="post">
              <input type="hidden" name="_action" value="scrape" />
              <button type="submit" className="btn btn--outline btn--small">
                Scrape Now
              </button>
            </Form>
            {"scraped" in (actionData ?? {}) && (
              <p style={{ marginTop: "0.5rem", fontFamily: "var(--font-mono)", fontSize: "0.8rem", color: "var(--sage)" }}>
                Scrape started. <Link to="/admin/logs">Check logs →</Link>
              </p>
            )}
          </div>
        )}
        </div>

        <div>
          <h3 style={{ marginBottom: "1rem" }}>Linked Stores</h3>
          <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", marginBottom: "1.5rem" }}>
            {stores.filter((s) => linkedSet.has(s.id)).map((store) => (
              <div key={store.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "0.5rem 0", borderBottom: "1px solid var(--parchment)" }}>
                <span style={{ fontSize: "0.9rem" }}>
                  {store.name}
                  <span style={{ color: "var(--slate)", fontSize: "0.75rem", marginLeft: "0.5rem" }}>
                    {[store.city, store.state_region].filter(Boolean).join(", ")}
                  </span>
                </span>
                <Form method="post" style={{ display: "inline" }}>
                  <input type="hidden" name="_action" value="unlink" />
                  <input type="hidden" name="store_id" value={store.id} />
                  <button type="submit" className="btn btn--outline btn--small" style={{ color: "var(--rust)" }}>
                    Remove
                  </button>
                </Form>
              </div>
            ))}
            {linkedSet.size === 0 && (
              <p style={{ color: "var(--slate)", fontSize: "0.85rem" }}>No stores linked yet.</p>
            )}
          </div>

          <h4 style={{ marginBottom: "0.75rem", fontSize: "0.8rem", fontFamily: "var(--font-mono)", textTransform: "uppercase", letterSpacing: "0.08em", color: "var(--slate)" }}>
            Add a store
          </h4>
          <Form method="post" style={{ display: "flex", gap: "0.5rem" }}>
            <input type="hidden" name="_action" value="link" />
            <select name="store_id" className="input" style={{ flex: 1 }}>
              {stores.filter((s) => !linkedSet.has(s.id)).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} — {[s.city, s.state_region].filter(Boolean).join(", ")}
                </option>
              ))}
            </select>
            <button type="submit" className="btn">Link</button>
          </Form>

          <div style={{ marginTop: "3rem", paddingTop: "1.5rem", borderTop: "1px solid var(--parchment)" }}>
            <h4 style={{ marginBottom: "0.75rem", color: "var(--rust)" }}>Danger Zone</h4>
            <Form method="post" onSubmit={(e) => { if (!confirm("Deactivate this brand?")) e.preventDefault(); }}>
              <input type="hidden" name="_action" value="delete" />
              <button type="submit" className="btn btn--outline" style={{ color: "var(--rust)", borderColor: "var(--rust)" }}>
                Deactivate Brand
              </button>
            </Form>
          </div>
        </div>
      </div>
    </div>
  );
}
