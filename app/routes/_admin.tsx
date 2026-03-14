import { json } from "@remix-run/cloudflare";
import { Link, NavLink, Outlet, useLoaderData } from "@remix-run/react";
import type { LoaderFunctionArgs } from "@remix-run/cloudflare";
import { requireAdmin } from "~/lib/auth.server";

export async function loader({ request, context }: LoaderFunctionArgs) {
  requireAdmin(request, context);
  return json({});
}

export default function AdminLayout() {
  return (
    <div className="admin-layout">
      <aside className="admin-sidebar">
        <Link to="/admin" className="admin-sidebar__logo">
          Brandmap Admin
        </Link>
        <nav>
          <NavLink to="/admin" end className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`}>
            Dashboard
          </NavLink>
          <NavLink to="/admin/brands" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`}>
            Brands
          </NavLink>
          <NavLink to="/admin/stores" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`}>
            Stores
          </NavLink>
          <NavLink to="/admin/logs" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`}>
            Scrape Logs
          </NavLink>
        </nav>
        <div style={{ marginTop: "auto", paddingTop: "2rem" }}>
          <Link to="/" className="admin-nav-link" style={{ fontSize: "0.75rem" }}>
            ← Public site
          </Link>
        </div>
      </aside>
      <main className="admin-content">
        <Outlet />
      </main>
    </div>
  );
}
