import { json } from "@remix-run/cloudflare";
import { requireAdmin } from "~/lib/auth.server";
import { Link, useLoaderData } from "@remix-run/react";
import type { LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { ADMIN_STORES_PAGE_SIZE, getAllStoresAdmin } from "~/lib/db.server";

export const meta: MetaFunction = () => [{ title: "Stores — Admin" }];

export async function loader({ request, context }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const page = Math.max(1, Math.floor(Number(new URL(request.url).searchParams.get("page"))) || 1);
  const { stores, total } = await getAllStoresAdmin(context, page);
  const pageCount = Math.max(1, Math.ceil(total / ADMIN_STORES_PAGE_SIZE));
  return json({ stores, total, page, pageCount });
}

export default function AdminStoresIndex() {
  const { stores, total, page, pageCount } = useLoaderData<typeof loader>();

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
        <h1>Stores <span style={{ fontSize: "0.9rem", color: "var(--slate)" }}>({total})</span></h1>
        <Link to="/admin/stores/new" className="btn">+ New Store</Link>
      </div>

      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>City</th>
              <th>State / Region</th>
              <th>Country</th>
              <th>Status</th>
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
          </tbody>
        </table>
      </div>

      {pageCount > 1 && (
        <div style={{ display: "flex", gap: "1rem", alignItems: "center", marginTop: "1rem" }}>
          {page > 1 ? <Link to={`?page=${page - 1}`} className="admin-link">← Prev</Link> : <span />}
          <span style={{ fontSize: "0.85rem" }}>Page {page} of {pageCount}</span>
          {page < pageCount && <Link to={`?page=${page + 1}`} className="admin-link">Next →</Link>}
        </div>
      )}
    </div>
  );
}
