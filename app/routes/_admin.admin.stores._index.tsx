import { useEffect, useRef, useState, type FormEvent } from "react";
import { Form, Link, useFetcher, useLoaderData, useSearchParams, useSubmit } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import {
  ADMIN_STORES_PAGE_SIZE,
  getAllStoresAdmin,
  getStoreCountries,
  getStoreStatusCounts,
  isAdminStoreSort,
  isAdminStoreStatus,
  setStoresActive,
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
  const q = params.get("q")?.trim() || undefined;

  const [{ stores, total }, countries, statusCounts] = await Promise.all([
    getAllStoresAdmin(context, page, ADMIN_STORES_PAGE_SIZE, { sort, dir, country, status, q }),
    getStoreCountries(context),
    getStoreStatusCounts(context, country, q),
  ]);
  const pageCount = Math.max(1, Math.ceil(total / ADMIN_STORES_PAGE_SIZE));
  return {
    stores, total, page, pageCount, sort: sort ?? null, dir, country: country ?? "",
    status: status ?? "", statusCounts, q: q ?? "",
    countries: countries
      .map((code) => ({ code, name: countryName(code) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// Bulk activate/deactivate of the checked rows. Posts to this URL, so filters stay put.
export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const form = await request.formData();
  const intent = form.get("_action");
  if (intent !== "activate" && intent !== "deactivate") {
    return { error: "Unknown action." };
  }
  const ids = form.getAll("id").map(Number).filter((id) => Number.isInteger(id) && id > 0);
  if (ids.length === 0) return { error: "No stores selected." };
  const changed = await setStoresActive(context, ids, intent === "activate");
  const verb = intent === "activate" ? "Activated" : "Deactivated";
  const unchanged = ids.length - changed;
  return {
    message: `${verb} ${changed} store${changed === 1 ? "" : "s"}` +
      (unchanged > 0 ? ` (${unchanged} already ${intent === "activate" ? "active" : "inactive"}).` : "."),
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
  const { stores, total, page, pageCount, sort, dir, country, countries, status, statusCounts, q } = useLoaderData<typeof loader>();
  // A fetcher keeps the bulk post from changing the URL; the list revalidates after it.
  const bulk = useFetcher<typeof action>();
  const actionData = bulk.data;
  const [searchParams] = useSearchParams();
  const submit = useSubmit();

  // Checked rows for bulk actions; cleared whenever the visible page changes.
  const [selected, setSelected] = useState<Set<number>>(new Set());
  useEffect(() => setSelected(new Set()), [stores]);
  const allSelected = stores.length > 0 && stores.every((s) => selected.has(s.id));
  const someSelected = selected.size > 0 && !allSelected;
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected;
  }, [someSelected]);
  const toggle = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(stores.map((s) => s.id)));
  const bulkBusy = bulk.state !== "idle";

  // Search submits as you type (debounced); the selects submit immediately.
  const searchTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(searchTimer.current), []);
  // Not keyed on q (a remount would steal focus mid-typing); follow URL changes made
  // elsewhere (Clear, back/forward) unless the user is typing in it.
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = searchInput.current;
    if (input && document.activeElement !== input) input.value = q;
  }, [q]);
  const onFilterChange = (e: FormEvent<HTMLFormElement>) => {
    const form = e.currentTarget;
    clearTimeout(searchTimer.current);
    if ((e.target as HTMLElement).id === "q") {
      searchTimer.current = setTimeout(() => submit(form, { replace: true, preventScrollReset: true }), 300);
    } else {
      submit(form);
    }
  };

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
        role="search"
        style={{ display: "flex", flexWrap: "wrap", gap: "0.75rem", alignItems: "center", marginBottom: "1rem" }}
        onChange={onFilterChange}
      >
        {sort && <input type="hidden" name="sort" value={sort} />}
        {sort && <input type="hidden" name="dir" value={dir} />}
        <label htmlFor="q" style={{ fontSize: "0.85rem" }}>Search</label>
        <input
          id="q"
          name="q"
          type="search"
          className="input"
          placeholder="Search name, city, region, address…"
          defaultValue={q}
          ref={searchInput}
          style={{ width: "18rem", maxWidth: "100%" }}
        />
        <label htmlFor="country" style={{ fontSize: "0.85rem" }}>Country</label>
        <select id="country" name="country" className="input" defaultValue={country} key={`country:${country}`} style={{ width: "auto" }}>
          <option value="">All countries</option>
          {countries.map((c) => (
            <option key={c.code} value={c.code}>{c.name}</option>
          ))}
        </select>
        <label htmlFor="status" style={{ fontSize: "0.85rem" }}>Status</label>
        <select id="status" name="status" className="input" defaultValue={status} key={`status:${status}`} style={{ width: "auto" }}>
          <option value="">All statuses ({statusCounts.total})</option>
          <option value="active">Active ({statusCounts.active})</option>
          <option value="inactive">Inactive ({statusCounts.inactive})</option>
        </select>
        <noscript><button type="submit" className="btn">Filter</button></noscript>
        {(country || status || q) && (
          <Link to={withParams({ country: null, status: null, q: null, page: null })} className="admin-link">Clear</Link>
        )}
      </Form>

      {actionData && "message" in actionData && (
        <p role="status" style={{ color: "var(--success)", marginBottom: "1rem" }}>{actionData.message}</p>
      )}
      {actionData && "error" in actionData && (
        <p role="alert" style={{ color: "var(--danger)", marginBottom: "1rem" }}>{actionData.error}</p>
      )}

      {/* Row checkboxes join this form via their form= attribute. */}
      <bulk.Form
        method="post"
        id="bulk-stores"
        style={{ display: "flex", gap: "0.75rem", alignItems: "center", marginBottom: "0.75rem", minHeight: "2rem" }}
      >
        <span style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>
          {selected.size > 0 ? `${selected.size} selected` : "Select stores to activate or deactivate them together"}
        </span>
        <button type="submit" name="_action" value="activate" className="btn" disabled={selected.size === 0 || bulkBusy}
          style={{ padding: "0.2rem 0.6rem" }}>
          Activate
        </button>
        <button type="submit" name="_action" value="deactivate" className="btn btn--outline" disabled={selected.size === 0 || bulkBusy}
          style={{ padding: "0.2rem 0.6rem" }}>
          Deactivate
        </button>
      </bulk.Form>

      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead>
            <tr>
              <th style={{ width: "2rem" }}>
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  aria-label="Select all stores on this page"
                  checked={allSelected}
                  onChange={toggleAll}
                  disabled={stores.length === 0}
                />
              </th>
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
                <td>
                  <input
                    type="checkbox"
                    form="bulk-stores"
                    name="id"
                    value={store.id}
                    aria-label={`Select ${store.name}`}
                    checked={selected.has(store.id)}
                    onChange={() => toggle(store.id)}
                  />
                </td>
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
                <td colSpan={COLUMNS.length + 2} style={{ color: "var(--text-muted)" }}>No stores match.</td>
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
