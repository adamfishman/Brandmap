import { redirect, Form, Link, useLoaderData, useActionData } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { getStoreById, updateStore, deleteStore } from "~/lib/db.server";
import { countryOptions, normalizeCountry, parseLocationForm, withGeoLabels } from "~/lib/geo.server";
import CountrySelect from "~/components/CountrySelect";

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? `Edit ${data.store.name} — Admin` : "Edit Store — Admin" },
];

export async function loader({ params, context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const store = await getStoreById(context, Number(params.id));
  if (!store) throw new Response("Not Found", { status: 404 });
  return {
    store: withGeoLabels(store),
    countries: countryOptions(),
    country: normalizeCountry(store.country) ?? store.country,
  };
}

export async function action({ params, request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const id = Number(params.id);
  const form = await request.formData();
  const _action = form.get("_action");

  if (_action === "delete") {
    await deleteStore(context, id);
    return redirect("/admin/stores");
  }

  const location = parseLocationForm(form);
  if ("error" in location) return location;

  const lat = form.get("lat") ? Number(form.get("lat")) : null;
  const lng = form.get("lng") ? Number(form.get("lng")) : null;

  await updateStore(context, id, {
    name: String(form.get("name")),
    address: String(form.get("address") || "") || undefined,
    city: String(form.get("city") || "") || undefined,
    state_region: location.state_region,
    country: location.country,
    postal_code: String(form.get("postal_code") || "") || undefined,
    lat: lat !== null && !isNaN(lat) ? lat : null,
    lng: lng !== null && !isNaN(lng) ? lng : null,
    website_url: String(form.get("website_url") || "") || undefined,
    instagram_url: String(form.get("instagram_url") || "") || undefined,
    google_place_id: String(form.get("google_place_id") || "") || undefined,
    phone: String(form.get("phone") || "") || undefined,
    is_online_only: form.get("is_online_only") === "1" ? 1 : 0,
    active: form.get("active") === "1" ? 1 : 0,
  });

  return { ok: true };
}

export default function EditStorePage() {
  const { store, countries, country } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();

  return (
    <div style={{ maxWidth: 640 }}>
      <div style={{ marginBottom: "1.5rem" }}>
        <Link to="/admin/stores" style={{ fontSize: "0.8rem", color: "var(--slate)" }}>
          ← Back to stores
        </Link>
      </div>
      <h1 style={{ marginBottom: "2rem" }}>{store.name}</h1>

      {"ok" in (actionData ?? {}) && (
        <p style={{ color: "var(--sage)", marginBottom: "1rem" }}>Saved.</p>
      )}
      {actionData && "error" in actionData && (
        <p style={{ color: "var(--rust)", marginBottom: "1rem" }}>{actionData.error}</p>
      )}

      <Form method="post" className="admin-form">
        <div className="form-field">
          <label htmlFor="name">Name *</label>
          <input id="name" name="name" type="text" className="input" defaultValue={store.name} required />
        </div>

        <div className="form-field">
          <label htmlFor="address">Street Address</label>
          <input id="address" name="address" type="text" className="input" defaultValue={store.address ?? ""} />
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "1rem" }}>
          <div className="form-field">
            <label htmlFor="city">City</label>
            <input id="city" name="city" type="text" className="input" defaultValue={store.city ?? ""} />
          </div>
          <div className="form-field">
            <label htmlFor="state_region">State / Region</label>
            <input id="state_region" name="state_region" type="text" className="input" defaultValue={store.state_region ?? ""} />
            {store.region_label && store.region_label !== store.state_region
              ? <small style={{ color: "var(--slate)" }}>{store.region_label}</small>
              : <small style={{ color: "var(--slate)" }}>Name or ISO 3166-2 code, e.g. NY, Tokyo, Bavaria</small>}
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "1rem" }}>
          <div className="form-field">
            <label htmlFor="country">Country</label>
            <CountrySelect options={countries} defaultValue={country} />
          </div>
          <div className="form-field">
            <label htmlFor="postal_code">Postal Code</label>
            <input id="postal_code" name="postal_code" type="text" className="input" defaultValue={store.postal_code ?? ""} />
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "1rem" }}>
          <div className="form-field">
            <label htmlFor="lat">Latitude</label>
            <input id="lat" name="lat" type="number" step="any" className="input mono" defaultValue={store.lat ?? ""} />
          </div>
          <div className="form-field">
            <label htmlFor="lng">Longitude</label>
            <input id="lng" name="lng" type="number" step="any" className="input mono" defaultValue={store.lng ?? ""} />
          </div>
        </div>

        <div className="form-field">
          <label htmlFor="website_url">Website URL</label>
          <input id="website_url" name="website_url" type="url" className="input" defaultValue={store.website_url ?? ""} />
        </div>

        <div className="form-field">
          <label htmlFor="instagram_url">Instagram URL</label>
          <input id="instagram_url" name="instagram_url" type="url" className="input" defaultValue={store.instagram_url ?? ""} />
        </div>

        <div className="form-field">
          <label htmlFor="google_place_id">Google Place ID</label>
          <input id="google_place_id" name="google_place_id" type="text" className="input mono" defaultValue={store.google_place_id ?? ""} />
        </div>

        <div className="form-field">
          <label htmlFor="phone">Phone</label>
          <input id="phone" name="phone" type="tel" className="input" defaultValue={store.phone ?? ""} />
        </div>

        <div className="form-field" style={{ display: "flex", gap: "1.5rem" }}>
          <label>
            <input type="checkbox" name="is_online_only" value="1" defaultChecked={store.is_online_only === 1} />
            {" "}Online only
          </label>
          <label>
            <input type="checkbox" name="active" value="1" defaultChecked={store.active === 1} />
            {" "}Active
          </label>
        </div>

        <div style={{ display: "flex", gap: "1rem", marginTop: "1.5rem" }}>
          <button type="submit" className="btn">Save Changes</button>
          <Link to={`/stores/${store.slug}`} target="_blank" className="btn btn--outline">
            View public page ↗
          </Link>
        </div>
      </Form>

      <div style={{ marginTop: "3rem", paddingTop: "1.5rem", borderTop: "1px solid var(--parchment)" }}>
        <h4 style={{ marginBottom: "0.75rem", color: "var(--rust)" }}>Danger Zone</h4>
        <Form method="post" onSubmit={(e) => { if (!confirm("Deactivate this store?")) e.preventDefault(); }}>
          <input type="hidden" name="_action" value="delete" />
          <button type="submit" className="btn btn--outline" style={{ color: "var(--rust)", borderColor: "var(--rust)" }}>
            Deactivate Store
          </button>
        </Form>
      </div>
    </div>
  );
}
