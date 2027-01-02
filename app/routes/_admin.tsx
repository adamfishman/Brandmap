import { useState } from "react";

import { Link, NavLink, Outlet, useLoaderData } from "react-router";
import type { LoaderFunctionArgs } from "react-router";
import { requireAdmin } from "~/lib/auth.server";

export async function loader({ request, context }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  requireAdmin(request, context);
  return {};
}

export default function AdminLayout() {
  const [menuOpen, setMenuOpen] = useState(false);
  const close = () => setMenuOpen(false);

  return (
    <div className="admin-layout">
      <aside className={`admin-sidebar${menuOpen ? " admin-sidebar--open" : ""}`}>
        <div className="admin-sidebar__header">
          <Link to="/admin" className="admin-sidebar__logo" onClick={close}>
            Brandmap Admin
          </Link>
          <button
            className={`admin-hamburger${menuOpen ? " admin-hamburger--open" : ""}`}
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(o => !o)}
          >
            <span />
            <span />
            <span />
          </button>
        </div>

        <nav className="admin-sidebar__nav">
          <NavLink to="/admin" end className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`} onClick={close}>
            Dashboard
          </NavLink>
          <NavLink to="/admin/stats" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`} onClick={close}>
            Stats
          </NavLink>
          <NavLink to="/admin/brands" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`} onClick={close}>
            Brands
          </NavLink>
          <NavLink to="/admin/stores" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`} onClick={close}>
            Stores
          </NavLink>
          <NavLink to="/admin/review" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`} onClick={close}>
            Review
          </NavLink>
          <NavLink to="/admin/map" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`} onClick={close}>
            Unconfirmed Map
          </NavLink>
          <NavLink to="/admin/duplicates" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`} onClick={close}>
            Duplicates
          </NavLink>
          <NavLink to="/admin/logs" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`} onClick={close}>
            Scrape Logs
          </NavLink>
          <NavLink to="/admin/ai-models" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`} onClick={close}>
            AI Models
          </NavLink>
          <NavLink to="/admin/ai-usage" className={({ isActive }) => `admin-nav-link${isActive ? " active" : ""}`} onClick={close}>
            AI Usage
          </NavLink>
          <div style={{ marginTop: "auto", paddingTop: "2rem" }}>
            <Link to="/" className="admin-nav-link" style={{ fontSize: "0.75rem" }} onClick={close}>
              ← Public site
            </Link>
          </div>
        </nav>
      </aside>
      <main className="admin-content">
        <Outlet />
      </main>
    </div>
  );
}
