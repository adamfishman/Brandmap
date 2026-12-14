import { useState } from "react";
import { Form, Link, useLoaderData } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { getHomeOverview, type HomeCity } from "~/lib/db.server";
import HomeMap from "~/components/HomeMap";

export const meta: MetaFunction = () => [
  { title: "Brandmap — Find the brands you love, wherever you travel" },
];

export async function loader({ context }: LoaderFunctionArgs) {
  return getHomeOverview(context);
}

// City buttons above the search; the map has a pin for every city
const CITY_CHIPS = 8;

function plural(n: number, one: string, many: string) {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

// The travel search reads "Tokyo, Japan" as the city in that country
function travelHref(c: Pick<HomeCity, "city" | "countryName">) {
  return `/travel?city=${encodeURIComponent(`${c.city}, ${c.countryName}`)}`;
}

const sameCity = (a: HomeCity | null, b: HomeCity) => a !== null && a.city === b.city && a.country === b.country;

export default function Index() {
  const { brandCount, storeCount, countryCount, topTags, cities } = useLoaderData<typeof loader>();
  const [selected, setSelected] = useState<HomeCity | null>(cities[0] ?? null);
  const counts = [
    brandCount > 0 && plural(brandCount, "brand", "brands"),
    storeCount > 0 && plural(storeCount, "shop", "shops"),
    countryCount > 0 && plural(countryCount, "country", "countries"),
  ].filter(Boolean);

  return (
    <div className="container">
      <section className={`home-top${cities.length ? "" : " home-top--no-map"}`}>
        <div className="home-intro">
          <h1>Find heritage shops anywhere</h1>
          <p className="home-intro__lede">
            Independent stores for Japanese, heritage and craft brands.
            Pick a city, search a destination, or tap a pin.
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
              <button type="submit" className="btn">Find shops</button>
            </div>
          </Form>

          {cities.length > 0 && (
            <div className="home-cities">
              <p className="home-cities__label" id="home-cities-label">Start with a city</p>
              <div className="home-cities__chips" role="group" aria-labelledby="home-cities-label">
                {cities.slice(0, CITY_CHIPS).map((c) => (
                  <button
                    key={`${c.country}:${c.city}`}
                    type="button"
                    className={`home-city${sameCity(selected, c) ? " home-city--on" : ""}`}
                    aria-pressed={sameCity(selected, c)}
                    onClick={() => setSelected(c)}
                  >
                    <span>{c.city}</span>
                    <span className="home-city__count">{c.count.toLocaleString()}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {counts.length > 0 && <p className="home-counts">{counts.join(" · ")}</p>}
        </div>

        {cities.length > 0 && (
          <div className="home-map">
            <HomeMap cities={cities} selected={selected} onSelect={setSelected} />
            {selected && (
              <div className="home-map__card" aria-live="polite">
                <p className="home-map__city">{selected.city}</p>
                <p className="home-map__meta">
                  {selected.countryName} · {plural(selected.count, "shop", "shops")}
                </p>
                <Link to={travelHref(selected)} className="btn home-map__go">
                  See shops in {selected.city}
                </Link>
              </div>
            )}
          </div>
        )}
      </section>

      {topTags.length > 0 && (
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
      )}

      <section className="home-ways">
        <Link to="/travel" className="home-way">
          <span className="home-way__title">Planning a trip?</span>
          <span>Type where you're going and see every shop within a short ride.</span>
        </Link>
        <Link to="/brands" className="home-way">
          <span className="home-way__title">Love one brand?</span>
          <span>Open it and see every shop that stocks it.</span>
        </Link>
        <Link to="/map" className="home-way">
          <span className="home-way__title">Just browsing?</span>
          <span>Open the full map and filter it by brand.</span>
        </Link>
      </section>
    </div>
  );
}
