import { Form, Link, useLoaderData } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { getHomeOverview } from "~/lib/db.server";

export const meta: MetaFunction = () => [
  { title: "Brandmap — Find the brands you love, wherever you travel" },
];

export async function loader({ context }: LoaderFunctionArgs) {
  return getHomeOverview(context);
}

function plural(n: number, one: string, many: string) {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

export default function Index() {
  const { brandCount, storeCount, countryCount, topTags } = useLoaderData<typeof loader>();
  const counts = [
    brandCount > 0 && plural(brandCount, "brand", "brands"),
    storeCount > 0 && plural(storeCount, "store", "stores"),
    countryCount > 0 && plural(countryCount, "country", "countries"),
  ].filter(Boolean);

  return (
    <div className="container">
      <section className="home-hero">
        <p className="page-header__eyebrow">Heritage · Craft · Slow Fashion</p>
        <h1>
          Find the brands <em>you love</em>, wherever you travel.
        </h1>
        <p className="home-hero__lede">
          Independent shops carrying heritage, Japanese and craft brands,
          mapped so you can find them on your next trip.
        </p>

        <Form method="get" action="/travel" className="home-search">
          <label htmlFor="home-city" className="home-search__label">Where are you headed?</label>
          <div className="search-row">
            <input
              id="home-city"
              className="input"
              name="city"
              placeholder="City or region, e.g. Tokyo, Portland, Bavaria"
              autoComplete="off"
              required
            />
            <button type="submit" className="btn">Find stores</button>
          </div>
        </Form>

        <p className="home-hero__alt">
          Or <Link to="/map">explore the map</Link>, or <Link to="/brands">browse every brand</Link>.
        </p>

        {counts.length > 0 && (
          <p className="home-counts">{counts.join(" · ")}</p>
        )}
      </section>

      {topTags.length > 0 && (
        <>
          <div className="divider" />
          <section className="home-section">
            <div className="home-section__header">
              <h2>Browse by style</h2>
              <Link to="/brands" className="home-section__more">All brands →</Link>
            </div>
            <div className="home-styles">
              {topTags.map(({ tag, count }) => (
                <Link key={tag} to={`/brands?tag=${encodeURIComponent(tag)}`} className="home-style">
                  <span>{tag.replace(/-/g, " ")}</span>
                  <span className="home-style__count">{count}</span>
                </Link>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
