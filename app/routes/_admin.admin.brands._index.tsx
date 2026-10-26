import { redirect, Form, Link, useLoaderData, useSubmit } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { getAllBrandsAdmin, setBrandActive, type AdminBrandRow } from "~/lib/db.server";
import { parseTags } from "~/lib/types";

const STATUSES = [
  { value: "active", label: "Active", test: (b: AdminBrandRow) => Boolean(b.active) },
  { value: "inactive", label: "Inactive", test: (b: AdminBrandRow) => !b.active },
  { value: "pending", label: "Pending review", test: (b: AdminBrandRow) => b.review_status === "pending" },
  { value: "rejected", label: "Rejected", test: (b: AdminBrandRow) => b.review_status === "rejected" },
] as const;

const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ", "#"];

// Index letter for a brand name: first letter with accents stripped, or "#" for digits/symbols.
function indexLetter(name: string): string {
  const first = name.trim().normalize("NFD").replace(/[̀-ͯ]/g, "").charAt(0).toUpperCase();
  return first >= "A" && first <= "Z" ? first : "#";
}

export async function loader({ request, url, context }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const all = await getAllBrandsAdmin(context);
  const statusParam = url.searchParams.get("status");
  const status = STATUSES.find((s) => s.value === statusParam);
  const brands = (status ? all.filter(status.test) : all)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return {
    brands,
    total: all.length,
    status: status?.value ?? "",
    statusCounts: Object.fromEntries(STATUSES.map((s) => [s.value, all.filter(s.test).length])),
  };
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const form = await request.formData();
  const id = Number(form.get("id"));
  await setBrandActive(context, id, form.get("active") === "1");
  // Keep the current filter when toggling a brand.
  const params = new URL(request.url).searchParams;
  params.delete("index");
  const qs = params.toString();
  return redirect(`/admin/brands${qs ? `?${qs}` : ""}`);
}

export default function AdminBrandsIndex() {
  const { brands, total, status, statusCounts } = useLoaderData<typeof loader>();
  const submit = useSubmit();

  const groups: { letter: string; brands: typeof brands }[] = [];
  for (const brand of brands) {
    const letter = indexLetter(brand.name);
    const last = groups[groups.length - 1];
    if (last?.letter === letter) last.brands.push(brand);
    else groups.push({ letter, brands: [brand] });
  }
  // "#" sorts first under localeCompare; list it last to match the index bar.
  groups.sort((a, b) => LETTERS.indexOf(a.letter) - LETTERS.indexOf(b.letter));
  const present = new Set(groups.map((g) => g.letter));

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
        <h1>
          Brands{" "}
          <span style={{ fontSize: "0.9rem", color: "var(--text-muted)" }}>
            ({status ? `${brands.length} of ${total}` : total})
          </span>
        </h1>
        <Link to="/admin/brands/new" className="btn">+ New Brand</Link>
      </div>

      <Form
        method="get"
        style={{ display: "flex", gap: "0.75rem", alignItems: "center", marginBottom: "1rem" }}
        onChange={(e) => submit(e.currentTarget)}
      >
        <label htmlFor="status" style={{ fontSize: "0.85rem" }}>Status</label>
        <select id="status" name="status" className="input" defaultValue={status} key={status} style={{ width: "auto" }}>
          <option value="">All statuses ({total})</option>
          {STATUSES.map((s) => (
            <option key={s.value} value={s.value}>{s.label} ({statusCounts[s.value]})</option>
          ))}
        </select>
        <noscript><button type="submit" className="btn">Filter</button></noscript>
        {status && <Link to="/admin/brands" className="admin-link">Clear</Link>}
      </Form>

      <nav className="admin-letter-index" aria-label="Jump to letter">
        {LETTERS.map((letter) =>
          present.has(letter) ? (
            <a key={letter} href={`#letter-${letter === "#" ? "other" : letter}`}>{letter}</a>
          ) : (
            <span key={letter} aria-disabled="true">{letter}</span>
          )
        )}
      </nav>

      <div className="admin-table-wrap">
        <table className="admin-table">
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
            {groups.flatMap(({ letter, brands: group }) => [
              <tr key={`letter-${letter}`} id={`letter-${letter === "#" ? "other" : letter}`} className="admin-letter-row">
                <th colSpan={6} scope="rowgroup">{letter}</th>
              </tr>,
              ...group.map((brand) => (
                <tr key={brand.id}>
                  <td>{brand.name}</td>
                  <td className="mono" style={{ fontSize: "0.75rem" }}>{brand.slug}</td>
                  <td>
                    <span className={`strategy strategy--${brand.scrape_strategy === "html_static" ? "html" : brand.scrape_strategy === "stockist_api" ? "api" : "manual"}`}>
                      {brand.scrape_strategy}
                    </span>
                  </td>
                  <td style={{ fontSize: "0.75rem" }}>
                    {parseTags(brand.tags).join(", ") || "—"}
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>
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
                  <td>
                    <Link to={`/admin/brands/${brand.id}`} className="admin-link">
                      Edit →
                    </Link>
                  </td>
                </tr>
              )),
            ])}
            {brands.length === 0 && (
              <tr>
                <td colSpan={6} style={{ color: "var(--text-muted)" }}>No brands match.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
