import { json } from "@remix-run/cloudflare";
import { Link, useLoaderData } from "@remix-run/react";
import type { LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { getAllStoresAdmin } from "~/lib/db.server";

export const meta: MetaFunction = () => [{ title: "Stores — Admin" }];

export async function loader({ context }: LoaderFunctionArgs) {
  const stores = await getAllStoresAdmin(context);
  return json({ stores });
}

export default function AdminStoresIndex() {
  const { stores } = useLoaderData<typeof loader>();

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
        <h1>Stores</h1>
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
    </div>
  );
}
