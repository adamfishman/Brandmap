import { useState } from "react";
import { Link, useLoaderData, useSearchParams } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { getAllBrands } from "~/lib/db.server";
import { filterBrands, skipRevalidateOnFilterChange } from "~/lib/filters";
import { useSearchQuery } from "~/lib/useSearchQuery";
import type { BrandListItem } from "~/lib/types";

export const meta: MetaFunction = () => [{ title: "Brands — Brandmap" }];

export const shouldRevalidate = skipRevalidateOnFilterChange;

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
  const [q, setQ] = useSearchQuery();
  // Phone widths hide the tag list behind a toggle; desktop always shows it
  const [tagsOpen, setTagsOpen] = useState(false);

  const filtered = filterBrands(brands, { q, tag: activeTag });

  // Update one param, keeping the others
  function setParam(key: string, value: string | null) {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { preventScrollReset: true },
    );
  }

  function toggleTag(tag: string) {
    setParam("tag", tag === activeTag ? null : tag);
    setTagsOpen(false);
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

      <div className="list-filters">
        <input
          type="search"
          className="input"
          placeholder="Search brands"
          aria-label="Search brands by name"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>

      <button
        type="button"
        className="tags-toggle"
        aria-expanded={tagsOpen}
        aria-controls="brand-tags"
        onClick={() => setTagsOpen((open) => !open)}
      >
        Filter by tag{activeTag ? `: ${activeTag}` : ""}
        <span aria-hidden="true">{tagsOpen ? " ▲" : " ▼"}</span>
      </button>

      <div id="brand-tags" className={`tags spacer tags--collapsible ${tagsOpen ? "is-open" : ""}`}>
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

      {(q || activeTag) && (
        <p className="list-filters__count">
          {filtered.length} of {brands.length} brand{brands.length !== 1 ? "s" : ""}
          {" · "}
          <button type="button" className="list-filters__clear" onClick={() => setSearchParams({}, { preventScrollReset: true })}>
            Clear filters
          </button>
        </p>
      )}

      {filtered.length === 0 && (
        <p className="list-filters__empty">No brands match your search.</p>
      )}

      <div className="brands-grid brands-grid--compact-mobile">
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
            {/* Phone-width summary; replaces the notes and meta row there */}
            <p className="brand-card__summary">
              {brand.store_count} store{brand.store_count !== 1 ? "s" : ""} · {brand.country_count}{" "}
              countr{brand.country_count !== 1 ? "ies" : "y"}
            </p>
            {brand.sustainability_notes && (
              <p className="brand-card__notes">{brand.sustainability_notes}</p>
            )}
            <div className="tags">
              {brand.parsedTags.map((tag: string) => (
                <span key={tag} className="tag">{tag}</span>
              ))}
              {brand.parsedTags.length > 2 && (
                <span className="brand-card__more-tags">+{brand.parsedTags.length - 2}</span>
              )}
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
