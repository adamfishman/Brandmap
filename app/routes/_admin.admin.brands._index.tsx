import { useEffect, useRef, type FormEvent } from "react";
import { redirect, Form, Link, useLoaderData, useSearchParams, useSubmit } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { ADMIN_BRAND_LETTERS, isAdminBrandLetter } from "~/lib/brand-letters";
import {
  ADMIN_BRANDS_PAGE_SIZE,
  getBrandLetters,
  getBrandsAdminPage,
  isAdminBrandStatus,
  setBrandActive,
} from "~/lib/db.server";
import { parseTags } from "~/lib/types";

export const meta: MetaFunction = () => [{ title: "Brands — Admin" }];

const STATUS_LABELS = {
  active: "Active",
  inactive: "Inactive",
  pending: "Pending review",
  rejected: "Rejected",
} as const;

export async function loader({ request, url, context }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const params = url.searchParams;
  const page = Math.max(1, Math.floor(Number(params.get("page"))) || 1);
  const statusParam = params.get("status");
  const status = isAdminBrandStatus(statusParam) ? statusParam : undefined;
  const letterParam = params.get("letter");
  const letter = isAdminBrandLetter(letterParam) ? letterParam : undefined;
  const q = params.get("q")?.trim() || undefined;

  // One after the other: both read the saved letter index, which the first rebuilds if it is out
  // of date, so the second finds it fresh instead of rebuilding it too.
  const { brands, total, statusCounts } = await getBrandsAdminPage(context, page, ADMIN_BRANDS_PAGE_SIZE, { status, letter, q });
  const letters = await getBrandLetters(context, q);
  return {
    brands, total, page,
    pageCount: Math.max(1, Math.ceil(total / ADMIN_BRANDS_PAGE_SIZE)),
    status: status ?? "", letter: letter ?? "", q: q ?? "",
    statusCounts, letters,
  };
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const form = await request.formData();
  const id = Number(form.get("id"));
  await setBrandActive(context, id, form.get("active") === "1");
  // Keep the current filters and page when toggling a brand.
  const qs = new URL(request.url).searchParams.toString();
  return redirect(`/admin/brands${qs ? `?${qs}` : ""}`);
}

export default function AdminBrandsIndex() {
  const { brands, total, page, pageCount, status, letter, q, statusCounts, letters } = useLoaderData<typeof loader>();
  const submit = useSubmit();
  const [searchParams] = useSearchParams();
  const present = new Set(letters);

  // Search submits as you type (debounced); the status select submits immediately.
  const searchTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(searchTimer.current), []);
  // Not keyed on q (a remount would steal focus mid-typing); follow URL changes made
  // elsewhere (Clear, back/forward) unless the user is typing in it.
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = searchInput.current;
    if (input && document.activeElement !== input) input.value = q;
  }, [q]);
  const onFilterChange = (e: FormEvent<HTMLFormElement>) => {
    const form = e.currentTarget;
    clearTimeout(searchTimer.current);
    if ((e.target as HTMLElement).id === "q") {
      searchTimer.current = setTimeout(() => submit(form, { replace: true, preventScrollReset: true }), 300);
    } else {
      submit(form);
    }
  };

  // Build a query string from the current params with overrides; empty values are dropped.
  const withParams = (overrides: Record<string, string | null>) => {
    const next = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(overrides)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    const qs = next.toString();
    return qs ? `?${qs}` : "?";
  };

  const filtered = Boolean(status || letter || q);

  return (
    <div>
      <div className="admin-page-head">
        <h1>
          Brands{" "}
          <span style={{ fontSize: "0.9rem", color: "var(--text-muted)" }}>({total})</span>
        </h1>
        <Link to="/admin/brands/new" className="btn">+ New Brand</Link>
      </div>

      <Form
        method="get"
        role="search"
        className="admin-filters"
        onChange={onFilterChange}
      >
        {letter && <input type="hidden" name="letter" value={letter} />}
        <div className="admin-filters__field admin-filters__field--search">
        <label htmlFor="q">Search</label>
        <input
          id="q"
          name="q"
          type="search"
          className="input"
          placeholder="Search name or slug…"
          defaultValue={q}
          ref={searchInput}
        />
        </div>
        <div className="admin-filters__field">
        <label htmlFor="status">Status</label>
        <select id="status" name="status" className="input" defaultValue={status} key={`status:${status}`}>
          <option value="">All statuses ({statusCounts.total})</option>
          {(Object.keys(STATUS_LABELS) as (keyof typeof STATUS_LABELS)[]).map((s) => (
            <option key={s} value={s}>{STATUS_LABELS[s]} ({statusCounts[s]})</option>
          ))}
        </select>
        </div>
        <noscript><button type="submit" className="btn">Filter</button></noscript>
        {filtered && <Link to="/admin/brands" className="admin-link">Clear</Link>}
      </Form>

      <nav className="admin-letter-index" aria-label="Filter by first letter">
        {letter ? <Link to={withParams({ letter: null, page: null })}>All</Link> : <span aria-current="page">All</span>}
        {ADMIN_BRAND_LETTERS.map((l) =>
          l === letter ? (
            <span key={l} aria-current="page" className="admin-letter-index__current">{l}</span>
          ) : present.has(l) ? (
            <Link key={l} to={withParams({ letter: l, page: null })}>{l}</Link>
          ) : (
            <span key={l} aria-disabled="true">{l}</span>
          )
        )}
      </nav>

      <div className="admin-table-wrap">
        <table className="admin-table admin-table--cards">
          <thead>
            <tr>
              <th>Name</th>
              <th>Slug</th>
              <th>Strategy</th>
              <th>Tags</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {brands.map((brand) => (
              <tr key={brand.id}>
                <td className="admin-card__title">{brand.name}</td>
                <td className="mono admin-card__wide" data-label="Slug" style={{ fontSize: "0.75rem" }}>{brand.slug}</td>
                <td data-label="Strategy">
                  <span className={`strategy strategy--${brand.scrape_strategy === "html_static" ? "html" : brand.scrape_strategy === "stockist_api" ? "api" : "manual"}`}>
                    {brand.scrape_strategy}
                  </span>
                </td>
                <td className="admin-card__wide" data-label="Tags" style={{ fontSize: "0.75rem" }}>
                  {parseTags(brand.tags).join(", ") || "—"}
                </td>
                <td data-label="Status" style={{ whiteSpace: "nowrap" }}>
                  <Form method="post" style={{ display: "inline" }}>
                    <input type="hidden" name="id" value={brand.id} />
                    <input type="hidden" name="active" value={brand.active ? "0" : "1"} />
                    <button
                      type="submit"
                      className={`status-badge ${brand.active ? "status-badge--active" : "status-badge--inactive"}`}
                      style={{ cursor: "pointer", border: "none", background: "none", padding: 0 }}
                    >
                      {brand.active ? "Active" : "Inactive"}
                    </button>
                  </Form>
                  {brand.review_status && (
                    <span className="mono" style={{ fontSize: "0.7rem", color: "var(--text-muted)", marginLeft: "0.5rem" }}>
                      {brand.review_status === "pending" ? "Pending review" : "Rejected"}
                    </span>
                  )}
                </td>
                <td className="admin-card__action">
                  <Link to={`/admin/brands/${brand.id}`} className="admin-link">
                    Edit →
                  </Link>
                </td>
              </tr>
            ))}
            {brands.length === 0 && (
              <tr>
                <td colSpan={6} className="admin-card__wide" style={{ color: "var(--text-muted)" }}>No brands match.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {pageCount > 1 && (
        <div className="admin-pager" style={{ marginTop: "1rem" }}>
          {page > 1 ? <Link to={withParams({ page: String(page - 1) })} className="admin-link">← Prev</Link> : <span />}
          <span style={{ fontSize: "0.85rem" }}>Page {page} of {pageCount}</span>
          {page < pageCount && <Link to={withParams({ page: String(page + 1) })} className="admin-link">Next →</Link>}
        </div>
      )}
    </div>
  );
}
