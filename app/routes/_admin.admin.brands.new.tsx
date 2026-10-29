import { redirect, Form, Link, useActionData } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import type { ActionFunctionArgs, MetaFunction } from "react-router";
import { createBrand } from "~/lib/db.server";

export const meta: MetaFunction = () => [{ title: "New Brand — Admin" }];

function toSlug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const form = await request.formData();
  const name = String(form.get("name") ?? "").trim();
  const slug = String(form.get("slug") ?? "").trim() || toSlug(name);

  if (!name || !slug) {
    return { error: "Name and slug are required." };
  }

  const tagsRaw = String(form.get("tags") ?? "");
  const tags = JSON.stringify(
    tagsRaw.split(",").map((t) => t.trim()).filter(Boolean)
  );

  const include_in_global = form.get("include_in_global") === "1" ? 1 : 0;

  let id: number;
  try {
    id = await createBrand(context, {
      name,
      slug,
      website_url: String(form.get("website_url") || "") || undefined,
      store_locator_url: String(form.get("store_locator_url") || "") || undefined,
      instagram_url: String(form.get("instagram_url") || "") || undefined,
      scrape_strategy: (form.get("scrape_strategy") as any) ?? "manual",
      sustainability_notes: String(form.get("sustainability_notes") || "") || undefined,
      tags,
      include_in_global,
    });
  } catch (err) {
    if (/UNIQUE constraint failed/i.test(String((err as Error)?.message ?? err))) {
      return { error: `A brand with the slug "${slug}" already exists.` };
    }
    throw err;
  }

  return redirect(`/admin/brands/${id}`);
}

export default function NewBrandPage() {
  const actionData = useActionData<typeof action>();

  return (
    <div style={{ maxWidth: 640 }}>
      <div style={{ marginBottom: "1.5rem" }}>
        <Link to="/admin/brands" style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
          ← Back to brands
        </Link>
      </div>
      <h1 style={{ marginBottom: "2rem" }}>New Brand</h1>

      {actionData?.error && (
        <p style={{ color: "var(--danger)", marginBottom: "1rem" }}>{actionData.error}</p>
      )}

      <Form method="post" className="admin-form">
        <div className="form-field">
          <label htmlFor="name">Name *</label>
          <input id="name" name="name" type="text" className="input" required />
        </div>

        <div className="form-field">
          <label htmlFor="slug">Slug *</label>
          <input id="slug" name="slug" type="text" className="input mono" placeholder="auto-generated from name" />
        </div>

        <div className="form-field">
          <label htmlFor="website_url">Website URL</label>
          <input id="website_url" name="website_url" type="url" className="input" />
        </div>

        <div className="form-field">
          <label htmlFor="store_locator_url">Store Locator URL</label>
          <input id="store_locator_url" name="store_locator_url" type="url" className="input" />
        </div>

        <div className="form-field">
          <label htmlFor="instagram_url">Instagram URL</label>
          <input id="instagram_url" name="instagram_url" type="url" className="input" />
        </div>

        <div className="form-field">
          <label htmlFor="scrape_strategy">Scrape Strategy</label>
          <select id="scrape_strategy" name="scrape_strategy" className="input">
            <option value="manual">Manual</option>
            <option value="html_static">HTML Static</option>
            <option value="stockist_api">Stockist API</option>
          </select>
        </div>

        <div className="form-field">
          <label htmlFor="sustainability_notes">Sustainability Notes</label>
          <textarea id="sustainability_notes" name="sustainability_notes" className="input" rows={4} />
        </div>

        <div className="form-field">
          <label htmlFor="tags">Tags (comma-separated)</label>
          <input id="tags" name="tags" type="text" className="input" placeholder="e.g. Japanese, denim, footwear" />
        </div>

        <div className="form-field">
          <label className="admin-checkbox">
            <input type="checkbox" name="include_in_global" value="1" defaultChecked />
            {" "}Include in "Run All Scrapers"
          </label>
        </div>

        <div style={{ display: "flex", gap: "1rem", marginTop: "1.5rem" }}>
          <button type="submit" className="btn">Create Brand</button>
          <Link to="/admin/brands" className="btn btn--outline">Cancel</Link>
        </div>
      </Form>
    </div>
  );
}
