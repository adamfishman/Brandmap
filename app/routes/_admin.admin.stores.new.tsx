import { redirect, Form, Link, useActionData, useLoaderData } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { createStore } from "~/lib/db.server";
import { countryOptions, parseLocationForm } from "~/lib/geo.server";
import CountrySelect from "~/components/CountrySelect";

export const meta: MetaFunction = () => [{ title: "New Store — Admin" }];

function toSlug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export async function loader({ request, context }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  return { countries: countryOptions() };
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const form = await request.formData();
  const name = String(form.get("name") ?? "").trim();
  const slug = String(form.get("slug") ?? "").trim() || toSlug(name);

  if (!name || !slug) {
    return { error: "Name and slug are required." };
  }

  const location = parseLocationForm(form);
  if ("error" in location) return location;

  const lat = form.get("lat") ? Number(form.get("lat")) : undefined;
  const lng = form.get("lng") ? Number(form.get("lng")) : undefined;

  let id: number;
  try {
    id = await createStore(context, {
      name,
      slug,
      address: String(form.get("address") || "") || undefined,
      city: String(form.get("city") || "") || undefined,
      state_region: location.state_region,
      country: location.country,
      postal_code: String(form.get("postal_code") || "") || undefined,
      lat: !isNaN(lat as number) ? lat : undefined,
      lng: !isNaN(lng as number) ? lng : undefined,
      website_url: String(form.get("website_url") || "") || undefined,
      instagram_url: String(form.get("instagram_url") || "") || undefined,
      google_place_id: String(form.get("google_place_id") || "") || undefined,
      phone: String(form.get("phone") || "") || undefined,
      is_online_only: form.get("is_online_only") === "1" ? 1 : 0,
    });
  } catch (err) {
    if (/UNIQUE constraint failed/i.test(String((err as Error)?.message ?? err))) {
      return { error: `A store with the slug "${slug}" already exists.` };
    }
    throw err;
  }

  return redirect(`/admin/stores/${id}`);
}

export default function NewStorePage() {
  const { countries } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();

  return (
    <div style={{ maxWidth: 640 }}>
      <div style={{ marginBottom: "1.5rem" }}>
        <Link to="/admin/stores" style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
          ← Back to stores
        </Link>
      </div>
      <h1 style={{ marginBottom: "2rem" }}>New Store</h1>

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
          <label htmlFor="address">Street Address</label>
          <input id="address" name="address" type="text" className="input" />
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "1rem" }}>
          <div className="form-field">
            <label htmlFor="city">City</label>
            <input id="city" name="city" type="text" className="input" />
          </div>
          <div className="form-field">
            <label htmlFor="state_region">State / Region</label>
            <input id="state_region" name="state_region" type="text" className="input" />
            <small style={{ color: "var(--text-muted)" }}>Name or ISO 3166-2 code, e.g. NY, Tokyo, Bavaria</small>
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "1rem" }}>
          <div className="form-field">
            <label htmlFor="country">Country</label>
            <CountrySelect options={countries} defaultValue="US" />
          </div>
          <div className="form-field">
            <label htmlFor="postal_code">Postal Code</label>
            <input id="postal_code" name="postal_code" type="text" className="input" />
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "1rem" }}>
          <div className="form-field">
            <label htmlFor="lat">Latitude</label>
            <input id="lat" name="lat" type="number" step="any" className="input mono" />
          </div>
          <div className="form-field">
            <label htmlFor="lng">Longitude</label>
            <input id="lng" name="lng" type="number" step="any" className="input mono" />
          </div>
        </div>

        <div className="form-field">
          <label htmlFor="website_url">Website URL</label>
          <input id="website_url" name="website_url" type="url" className="input" />
        </div>

        <div className="form-field">
          <label htmlFor="instagram_url">Instagram URL</label>
          <input id="instagram_url" name="instagram_url" type="url" className="input" />
        </div>

        <div className="form-field">
          <label htmlFor="google_place_id">Google Place ID</label>
          <input id="google_place_id" name="google_place_id" type="text" className="input mono" />
        </div>

        <div className="form-field">
          <label htmlFor="phone">Phone</label>
          <input id="phone" name="phone" type="tel" className="input" />
        </div>

        <div className="form-field">
          <label>
            <input type="checkbox" name="is_online_only" value="1" />
            {" "}Online only (no physical location)
          </label>
        </div>

        <div style={{ display: "flex", gap: "1rem", marginTop: "1.5rem" }}>
          <button type="submit" className="btn">Create Store</button>
          <Link to="/admin/stores" className="btn btn--outline">Cancel</Link>
        </div>
      </Form>
    </div>
  );
}
