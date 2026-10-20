import { Form, Link, useLoaderData, useSearchParams, useSubmit } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import {
  ADMIN_STORES_PAGE_SIZE,
  getAllStoresAdmin,
  getStoreCountries,
  getStoreStatusCounts,
  isAdminStoreSort,
  isAdminStoreStatus,
} from "~/lib/db.server";
import type { AdminStoreSort } from "~/lib/db.server";
import { countryName } from "~/lib/geo.server";

export const meta: MetaFunction = () => [{ title: "Stores — Admin" }];

export async function loader({ request, url, context }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const params = url.searchParams;
  const page = Math.max(1, Math.floor(Number(params.get("page"))) || 1);
  const sortParam = params.get("sort");
  const sort = isAdminStoreSort(sortParam) ? sortParam : undefined;
  const dir = params.get("dir") === "desc" ? "desc" : "asc";
  const country = params.get("country") || undefined;
  const statusParam = params.get("status");
  const status = isAdminStoreStatus(statusParam) ? statusParam : undefined;

  const [{ stores, total }, countries, statusCounts] = await Promise.all([
    getAllStoresAdmin(context, page, ADMIN_STORES_PAGE_SIZE, { sort, dir, country, status }),
    getStoreCountries(context),
    getStoreStatusCounts(context, country),
  ]);
  const pageCount = Math.max(1, Math.ceil(total / ADMIN_STORES_PAGE_SIZE));
  return {
    stores, total, page, pageCount, sort: sort ?? null, dir, country: country ?? "",
    status: status ?? "", statusCounts,
    countries: countries
      .map((code) => ({ code, name: countryName(code) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

const COLUMNS: { key: AdminStoreSort; label: string }[] = [
  { key: "name", label: "Name" },
  { key: "city", label: "City" },
  { key: "state_region", label: "State / Region" },
  { key: "country", label: "Country" },
  { key: "active", label: "Status" },
];

export default function AdminStoresIndex() {
  const { stores, total, page, pageCount, sort, dir, country, countries, status, statusCounts } = useLoaderData<typeof loader>();
  const [searchParams] = useSearchParams();
  const submit = useSubmit();

  // Build a query string from the current params with overrides; empty values are dropped.
  const withParams = (overrides: Record<string, string | null>) => {
    const next = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(overrides)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    const qs = next.toString();
    return qs ? `?${qs}` : "?";
  };

  const sortLink = (key: AdminStoreSort) =>
    withParams({ sort: key, dir: sort === key && dir === "asc" ? "desc" : "asc", page: null });

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
        <h1>Stores <span style={{ fontSize: "0.9rem", color: "var(--text-muted)" }}>({total})</span></h1>
        <Link to="/admin/stores/new" className="btn">+ New Store</Link>
      </div>

      <Form
        method="get"
        style={{ display: "flex", gap: "0.75rem", alignItems: "center", marginBottom: "1rem" }}
        onChange={(e) => submit(e.currentTarget)}
      >
        {sort && <input type="hidden" name="sort" value={sort} />}
        {sort && <input type="hidden" name="dir" value={dir} />}
        <label htmlFor="country" style={{ fontSize: "0.85rem" }}>Country</label>
        <select id="country" name="country" className="input" defaultValue={country} key={country} style={{ width: "auto" }}>
          <option value="">All countries</option>
          {countries.map((c) => (
            <option key={c.code} value={c.code}>{c.name}</option>
          ))}
        </select>
        <label htmlFor="status" style={{ fontSize: "0.85rem" }}>Status</label>
        <select id="status" name="status" className="input" defaultValue={status} key={status} style={{ width: "auto" }}>
          <option value="">All statuses ({statusCounts.total})</option>
          <option value="active">Active ({statusCounts.active})</option>
          <option value="inactive">Inactive ({statusCounts.inactive})</option>
        </select>
        <noscript><button type="submit" className="btn">Filter</button></noscript>
        {(country || status) && (
          <Link to={withParams({ country: null, status: null, page: null })} className="admin-link">Clear</Link>
        )}
      </Form>

      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead>
            <tr>
              {COLUMNS.map(({ key, label }) => (
                <th key={key} aria-sort={sort === key ? (dir === "asc" ? "ascending" : "descending") : undefined}>
                  <Link to={sortLink(key)} className="admin-sort-link" preventScrollReset>
                    {label}
                    <span aria-hidden="true">{sort === key ? (dir === "asc" ? " ▲" : " ▼") : ""}</span>
                  </Link>
                </th>
              ))}
              <th></th>
            </tr>
          </thead>
          <tbody>
            {stores.map((store) => (
              <tr key={store.id}>
                <td>{store.name}</td>
                <td>{store.city || "—"}</td>
                <td>{store.state_region || "—"}</td>
                <td>{store.country}</td>
                <td>
                  <span className={`status-badge ${store.active ? "status-badge--active" : "status-badge--inactive"}`}>
                    {store.active ? "Active" : "Inactive"}
                  </span>
                </td>
                <td>
                  <Link to={`/admin/stores/${store.id}`} className="admin-link">
                    Edit →
                  </Link>
                </td>
              </tr>
            ))}
            {stores.length === 0 && (
              <tr>
                <td colSpan={COLUMNS.length + 1} style={{ color: "var(--text-muted)" }}>No stores match.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {pageCount > 1 && (
        <div style={{ display: "flex", gap: "1rem", alignItems: "center", marginTop: "1rem" }}>
          {page > 1 ? <Link to={withParams({ page: String(page - 1) })} className="admin-link">← Prev</Link> : <span />}
          <span style={{ fontSize: "0.85rem" }}>Page {page} of {pageCount}</span>
          {page < pageCount && <Link to={withParams({ page: String(page + 1) })} className="admin-link">Next →</Link>}
        </div>
      )}
    </div>
  );
}
