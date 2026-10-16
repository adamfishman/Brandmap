import { useState } from "react";
import { NavLink, Outlet, useLoaderData } from "react-router";
import type { LoaderFunctionArgs } from "react-router";
import { isAdmin } from "~/lib/auth.server";
import AdminBar from "~/components/AdminBar";
import { skipRevalidateOnFilterChange } from "~/lib/filters";

// Admin status can't change from a query-string tweak (e.g. list filters)
export const shouldRevalidate = skipRevalidateOnFilterChange;

export async function loader({ request, context }: LoaderFunctionArgs) {
  return { isAdmin: await isAdmin(request, context) };
}

export default function PublicLayout() {
  const { isAdmin } = useLoaderData<typeof loader>();
  const [menuOpen, setMenuOpen] = useState(false);
  const close = () => setMenuOpen(false);

  return (
    <>
      {isAdmin && <AdminBar />}
      <nav className="nav">
        <div className="container nav__inner">
          <NavLink to="/" className="nav__logo" onClick={close}>
            Brand<span>map</span>
          </NavLink>

          <button
            className={`nav__hamburger${menuOpen ? " nav__hamburger--open" : ""}`}
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(o => !o)}
          >
            <span />
            <span />
            <span />
          </button>

          <ul className={`nav__links${menuOpen ? " nav__links--open" : ""}`}>
            <li><NavLink to="/brands" onClick={close}>Brands</NavLink></li>
            <li><NavLink to="/stores" onClick={close}>Stores</NavLink></li>
            <li><NavLink to="/travel" onClick={close}>Travel</NavLink></li>
            <li><NavLink to="/map" onClick={close}>Map</NavLink></li>
          </ul>
        </div>
      </nav>
      <main>
        <Outlet />
      </main>
    </>
  );
}
