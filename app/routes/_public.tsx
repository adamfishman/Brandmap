import { NavLink, Outlet } from "@remix-run/react";

export default function PublicLayout() {
  return (
    <>
      <nav className="nav">
        <div className="container nav__inner">
          <NavLink to="/" className="nav__logo">
            Brand<span>map</span>
          </NavLink>
          <ul className="nav__links">
            <li><NavLink to="/brands">Brands</NavLink></li>
            <li><NavLink to="/stores">Stores</NavLink></li>
            <li><NavLink to="/travel">Travel</NavLink></li>
            <li><NavLink to="/map">Map</NavLink></li>
          </ul>
        </div>
      </nav>
      <main>
        <Outlet />
      </main>
    </>
  );
}
