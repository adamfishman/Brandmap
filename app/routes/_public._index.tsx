import { Link } from "@remix-run/react";
import type { MetaFunction } from "@remix-run/cloudflare";

export const meta: MetaFunction = () => [
  { title: "Brandmap — Find the brands you love, wherever you travel" },
];

export default function Index() {
  return (
    <div className="container">
      <section style={{ padding: "6rem 0 4rem", maxWidth: 640 }}>
        <p className="page-header__eyebrow">Heritage · Craft · Slow Fashion</p>
        <h1 style={{ marginBottom: "1.5rem" }}>
          Find the brands<br />
          <em>you love</em>,<br />
          wherever you travel.
        </h1>
        <p style={{ fontSize: "1.1rem", color: "var(--slate)", marginBottom: "2.5rem", lineHeight: 1.7 }}>
          A curated map of independent retailers carrying the heritage,
          Japanese, and craft menswear brands worth seeking out.
          No algorithms. No ads. Just good stores.
        </p>
        <div style={{ display: "flex", gap: "1rem", flexWrap: "wrap" }}>
          <Link to="/travel" className="btn">Plan a trip</Link>
          <Link to="/brands" className="btn btn--outline">Browse brands</Link>
        </div>
      </section>

      <div className="divider" />

      <section style={{ padding: "3rem 0 5rem" }}>
        <div style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
          gap: "2rem"
        }}>
          {[
            { n: "10", label: "Curated brands" },
            { n: "9+", label: "Seed stores" },
            { n: "US", label: "& worldwide" },
          ].map(({ n, label }) => (
            <div key={label}>
              <div style={{
                fontFamily: "var(--font-display)",
                fontSize: "3rem",
                color: "var(--rust)",
                lineHeight: 1
              }}>{n}</div>
              <div style={{
                fontFamily: "var(--font-mono)",
                fontSize: "0.75rem",
                letterSpacing: "0.1em",
                textTransform: "uppercase",
                color: "var(--slate)",
                marginTop: "0.5rem"
              }}>{label}</div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
