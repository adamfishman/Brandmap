import { Form, Link, useLoaderData } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import {
  acceptSuggestedWebsite, dismissSuggestedWebsite, getPendingBrands, getWebsiteSuggestions, reviewBrand,
} from "~/lib/db.server";

export const meta: MetaFunction = () => [{ title: "Review — Admin" }];

export async function loader({ context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const [brands, websites] = await Promise.all([
    getPendingBrands(context),
    getWebsiteSuggestions(context),
  ]);
  return { brands, websites };
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const form = await request.formData();
  const id = Number(form.get("id"));
  switch (form.get("_action")) {
    case "approve_brand": await reviewBrand(context, id, "approve"); break;
    case "reject_brand": await reviewBrand(context, id, "reject"); break;
    case "accept_website": await acceptSuggestedWebsite(context, id); break;
    case "dismiss_website": await dismissSuggestedWebsite(context, id); break;
    default: throw new Response("Bad Request", { status: 400 });
  }
  return { ok: true };
}

export default function AdminReviewPage() {
  const { brands, websites } = useLoaderData<typeof loader>();

  return (
    <div>
      <h1 style={{ marginBottom: "1.5rem" }}>Review</h1>

      <h2 style={{ marginBottom: "0.5rem" }}>Discovered brands ({brands.length})</h2>
      <p style={{ color: "var(--slate)", fontSize: "0.85rem", marginBottom: "1rem" }}>
        Found on store websites. Approving publishes the brand and its store links; rejecting hides it
        and stops later scrapes from adding it again.
      </p>
      {brands.length === 0 ? (
        <p style={{ color: "var(--slate)" }}>Nothing to review.</p>
      ) : (
        <div className="admin-table-wrap" style={{ marginBottom: "3rem" }}>
          <table className="admin-table">
            <thead>
              <tr><th>Brand</th><th>Stores</th><th>Seen at</th><th></th></tr>
            </thead>
            <tbody>
              {brands.map((b) => (
                <tr key={b.id}>
                  <td><Link to={`/admin/brands/${b.id}`} className="admin-link">{b.name}</Link></td>
                  <td className="mono">{b.store_count}</td>
                  <td style={{ fontSize: "0.75rem", maxWidth: 280 }}>{b.store_names ?? "—"}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <ReviewButtons id={b.id} accept="approve_brand" reject="reject_brand" acceptLabel="Approve" rejectLabel="Reject" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2 style={{ marginBottom: "0.5rem" }}>Suggested store websites ({websites.length})</h2>
      <p style={{ color: "var(--slate)", fontSize: "0.85rem", marginBottom: "1rem" }}>
        Found by web search. Accepted websites are scraped for brands on the next run.
      </p>
      {websites.length === 0 ? (
        <p style={{ color: "var(--slate)" }}>Nothing to review.</p>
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
                    <ReviewButtons id={s.id} accept="accept_website" reject="dismiss_website" acceptLabel="Accept" rejectLabel="Dismiss" />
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

function ReviewButtons({ id, accept, reject, acceptLabel, rejectLabel }: {
  id: number; accept: string; reject: string; acceptLabel: string; rejectLabel: string;
}) {
  return (
    <Form method="post" style={{ display: "inline-flex", gap: "0.5rem" }}>
      <input type="hidden" name="id" value={id} />
      <button type="submit" name="_action" value={accept} className="btn" style={{ padding: "0.25rem 0.75rem" }}>{acceptLabel}</button>
      <button type="submit" name="_action" value={reject} className="btn btn--outline" style={{ padding: "0.25rem 0.75rem" }}>{rejectLabel}</button>
    </Form>
  );
}
