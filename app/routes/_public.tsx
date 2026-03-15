import { useState } from "react";
import { NavLink, Outlet, useNavigate } from "@remix-run/react";

export default function PublicLayout() {
  const [menuOpen, setMenuOpen] = useState(false);
  const close = () => setMenuOpen(false);

  return (
    <>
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
