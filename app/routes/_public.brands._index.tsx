import { Link, useLoaderData, useSearchParams } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { getAllBrands } from "~/lib/db.server";
import type { BrandListItem } from "~/lib/types";

export const meta: MetaFunction = () => [{ title: "Brands — Brandmap" }];

export async function loader({ context }: LoaderFunctionArgs) {
  const brands = await getAllBrands(context);
  // Collect all unique tags
  const allTags = Array.from(
    new Set(brands.flatMap(b => b.parsedTags))
  ).sort();
  return { brands, allTags };
}

export default function BrandsPage() {
  const { brands, allTags } = useLoaderData<typeof loader>();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTag = searchParams.get("tag");

  const filtered = activeTag
    ? brands.filter((b: BrandListItem) => b.parsedTags.includes(activeTag))
    : brands;

  function toggleTag(tag: string) {
    setSearchParams(tag === activeTag ? {} : { tag });
  }

  return (
    <div className="container">
      <div className="page-header">
        <p className="page-header__eyebrow">Our collection</p>
        <h1 className="page-header__title">Brands</h1>
        <p className="page-header__subtitle">
          {brands.length} curated brands worth traveling for
        </p>
      </div>

      <div className="tags spacer">
        {allTags.map((tag: string) => (
          <button
            key={tag}
            className={`tag ${activeTag === tag ? "active" : ""}`}
            onClick={() => toggleTag(tag)}
          >
            {tag}
          </button>
        ))}
      </div>

      <div className="brands-grid">
        {filtered.map((brand: BrandListItem) => (
          <Link
            key={brand.id}
            to={`/brands/${brand.slug}`}
            className="brand-card"
          >
            <div className="brand-card__top">
              <div className="brand-card__name">{brand.name}</div>
              <span className="brand-card__lot">Lot {String(brand.id).padStart(3, "0")}</span>
            </div>
            {brand.sustainability_notes && (
              <p className="brand-card__notes">{brand.sustainability_notes}</p>
            )}
            <div className="tags">
              {brand.parsedTags.map((tag: string) => (
                <span key={tag} className="tag">{tag}</span>
              ))}
            </div>
            <div className="brand-card__meta">
              <span className="brand-card__field">
                Stores<b>{brand.store_count}</b>
              </span>
              <span className="brand-card__field">
                Countries<b>{brand.country_count}</b>
              </span>
              <span className="brand-card__field">
                Data<b className="brand-card__field-text">{brand.scrape_strategy === "manual" ? "Manual" : "Synced"}</b>
              </span>
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
