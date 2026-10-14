import { json, redirect } from "@remix-run/cloudflare";
import { requireAdmin } from "~/lib/auth.server";
import { Form, Link, useLoaderData } from "@remix-run/react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/cloudflare";
import { getAllBrandsAdmin, setBrandActive } from "~/lib/db.server";
import { parseTags } from "~/lib/types";

export async function loader({ context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const brands = await getAllBrandsAdmin(context);
  return json({ brands });
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const form = await request.formData();
  const id = Number(form.get("id"));
  await setBrandActive(context, id, form.get("active") === "1");
  return redirect("/admin/brands");
}

export default function AdminBrandsIndex() {
  const { brands } = useLoaderData<typeof loader>();

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
        <h1>Brands</h1>
        <Link to="/admin/brands/new" className="btn">+ New Brand</Link>
      </div>

      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Slug</th>
              <th>Strategy</th>
              <th>Tags</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {brands.map((brand) => (
              <tr key={brand.id}>
                <td>{brand.name}</td>
                <td className="mono" style={{ fontSize: "0.75rem" }}>{brand.slug}</td>
                <td>
                  <span className={`strategy strategy--${brand.scrape_strategy === "html_static" ? "html" : brand.scrape_strategy === "stockist_api" ? "api" : "manual"}`}>
                    {brand.scrape_strategy}
                  </span>
                </td>
                <td style={{ fontSize: "0.75rem" }}>
                  {parseTags(brand.tags).join(", ") || "—"}
                </td>
                <td>
                  <Form method="post" style={{ display: "inline" }}>
                    <input type="hidden" name="id" value={brand.id} />
                    <input type="hidden" name="active" value={brand.active ? "0" : "1"} />
                    <button
                      type="submit"
                      className={`status-badge ${brand.active ? "status-badge--active" : "status-badge--inactive"}`}
                      style={{ cursor: "pointer", border: "none", background: "none", padding: 0 }}
                    >
                      {brand.active ? "Active" : "Inactive"}
                    </button>
                  </Form>
                </td>
                <td>
                  <Link to={`/admin/brands/${brand.id}`} className="admin-link">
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
