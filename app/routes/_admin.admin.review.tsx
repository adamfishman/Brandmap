import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import {
  acceptSuggestedWebsite, dismissSuggestedWebsite, getBrandById, getDiscoveredBrands, getRejectedBrands,
  getWebsiteSuggestions, publishRejectedBrand,
} from "~/lib/db.server";
import { getEnv } from "~/load-context";
import { enrichBrand } from "../../worker/brand-enrich";

export const meta: MetaFunction = () => [{ title: "Review — Admin" }];

export async function loader({ context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const db = getEnv(context).DB;
  const [rejected, websites, discovered, discoveredCount] = await Promise.all([
    getRejectedBrands(context),
    getWebsiteSuggestions(context),
    getDiscoveredBrands(context),
    db.prepare(`SELECT COUNT(*) AS n FROM brands WHERE review_status = 'pending'`).first<{ n: number }>(),
  ]);
  return { rejected, websites, discovered, discoveredCount: discoveredCount?.n ?? 0 };
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const form = await request.formData();
  const id = Number(form.get("id"));
  switch (form.get("_action")) {
    case "publish_brand": await publishRejectedBrand(context, id); break;
    case "accept_website": await acceptSuggestedWebsite(context, id); break;
    case "dismiss_website": await dismissSuggestedWebsite(context, id); break;
    case "research_brand": {
      // One AI call with web search; publishes, rejects or merges the brand
      const brand = await getBrandById(context, id);
      if (!brand) throw new Response("Not Found", { status: 404 });
      try {
        const r = await enrichBrand(brand, getEnv(context));
        return { ok: true, researched: `${brand.name} — ${r.outcome}: ${r.detail}` };
      } catch (err) {
        return { ok: false, researched: `${brand.name} — failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    default: throw new Response("Bad Request", { status: 400 });
  }
  return { ok: true };
}

export default function AdminReviewPage() {
  const { rejected, websites, discovered, discoveredCount } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const researching = navigation.formData?.get("_action") === "research_brand" ? Number(navigation.formData.get("id")) : null;

  return (
    <div>
      <h1 style={{ marginBottom: "1.5rem" }}>Review</h1>

      <h2 style={{ marginBottom: "0.5rem" }}>Discovered brands ({discoveredCount})</h2>
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1rem" }}>
        Found on store websites, hidden until researched. They aren't researched automatically; pick the ones you
        care about. Research looks the brand up on the web, then publishes it or rejects it for fit.
        {discoveredCount > discovered.length && <> Showing the {discovered.length} carried by the most stores.</>}
      </p>
      {actionData && "researched" in actionData && (
        <p style={{ color: actionData.ok ? "var(--success)" : "var(--danger)", fontSize: "0.85rem", marginBottom: "1rem" }}>
          {actionData.researched}
        </p>
      )}
      {discovered.length === 0 ? (
        <p style={{ color: "var(--text-muted)", marginBottom: "3rem" }}>Nothing waiting.</p>
      ) : (
        <div className="admin-table-wrap" style={{ marginBottom: "3rem", maxHeight: 480, overflowY: "auto" }}>
          <table className="admin-table">
            <thead>
              <tr><th>Brand</th><th>Stores</th><th>Seen at</th><th></th></tr>
            </thead>
            <tbody>
              {discovered.map((b) => (
                <tr key={b.id}>
                  <td><Link to={`/admin/brands/${b.id}`} className="admin-link">{b.name}</Link></td>
                  <td className="mono">{b.store_count}</td>
                  <td style={{ fontSize: "0.75rem", maxWidth: 260 }}>{b.store_names ?? "—"}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <Form method="post">
                      <input type="hidden" name="id" value={b.id} />
                      <button type="submit" name="_action" value="research_brand" className="btn btn--outline"
                        disabled={researching !== null} style={{ padding: "0.25rem 0.75rem" }}>
                        {researching === b.id ? "Researching…" : "Research"}
                      </button>
                    </Form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2 style={{ marginBottom: "0.5rem" }}>Auto-rejected brands ({rejected.length})</h2>
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1rem" }}>
        Researched brands that were held back as fast fashion, mass-market, or not a brand at all. Publishing one
        overrides that and restores its store links.
      </p>
      {rejected.length === 0 ? (
        <p style={{ color: "var(--text-muted)", marginBottom: "3rem" }}>Nothing rejected.</p>
      ) : (
        <div className="admin-table-wrap" style={{ marginBottom: "3rem" }}>
          <table className="admin-table">
            <thead>
              <tr><th>Brand</th><th>Reason</th><th>Seen at</th><th></th></tr>
            </thead>
            <tbody>
              {rejected.map((b) => (
                <tr key={b.id}>
                  <td>
                    <Link to={`/admin/brands/${b.id}`} className="admin-link">{b.name}</Link>
                    {b.website_url && (
                      <div style={{ fontSize: "0.7rem" }}>
                        <a href={b.website_url} target="_blank" rel="noopener noreferrer">{new URL(b.website_url).hostname}</a>
                      </div>
                    )}
                  </td>
                  <td style={{ fontSize: "0.8rem", maxWidth: 320 }}>{b.review_note ?? "—"}</td>
                  <td style={{ fontSize: "0.75rem", maxWidth: 220 }}>{b.store_names ?? "—"}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <Form method="post">
                      <input type="hidden" name="id" value={b.id} />
                      <button type="submit" name="_action" value="publish_brand" className="btn btn--outline" style={{ padding: "0.25rem 0.75rem" }}>
                        Publish anyway
                      </button>
                    </Form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2 style={{ marginBottom: "0.5rem" }}>Suggested store websites ({websites.length})</h2>
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1rem" }}>
        Found by web search. Accepted websites are scraped for brands on the next run.
      </p>
      {websites.length === 0 ? (
        <p style={{ color: "var(--text-muted)" }}>Nothing to review.</p>
      ) : (
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr><th>Store</th><th>Location</th><th>Suggested website</th><th></th></tr>
            </thead>
            <tbody>
              {websites.map((s) => (
                <tr key={s.id}>
                  <td><Link to={`/admin/stores/${s.id}`} className="admin-link">{s.name}</Link></td>
                  <td style={{ fontSize: "0.75rem" }}>{[s.city, s.country].filter(Boolean).join(", ")}</td>
                  <td style={{ fontSize: "0.8rem", wordBreak: "break-all" }}>
                    <a href={s.suggested_website_url} target="_blank" rel="noopener noreferrer">{s.suggested_website_url}</a>
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <Form method="post" style={{ display: "inline-flex", gap: "0.5rem" }}>
                      <input type="hidden" name="id" value={s.id} />
                      <button type="submit" name="_action" value="accept_website" className="btn" style={{ padding: "0.25rem 0.75rem" }}>Accept</button>
                      <button type="submit" name="_action" value="dismiss_website" className="btn btn--outline" style={{ padding: "0.25rem 0.75rem" }}>Dismiss</button>
                    </Form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
