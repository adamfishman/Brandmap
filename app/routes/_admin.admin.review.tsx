import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import {
  acceptSuggestedWebsite, countCloseCallBrands, dismissSuggestedWebsite, getAutoPublishedBrands, getBrandById,
  getCloseCallBrands, getRejectedBrands, getWebsiteSuggestions, publishPendingBrand, publishRejectedBrand,
  rejectBrandInReview, type WebsiteSuggestion,
} from "~/lib/db.server";
import { hostOf } from "~/lib/url";
import { parseTags } from "~/lib/types";
import { getEnv } from "~/load-context";
import { enrichBrand, PUBLISH_AT, REJECT_BELOW } from "../../worker/brand-enrich";
import { dailyResearchLimit, loadPendingLeads, queueBrandResearch, rankPendingBrands, rejectSetAside } from "../../worker/brand-triage";
import { websiteMatchesName } from "../../worker/website-finder";

export const meta: MetaFunction = () => [{ title: "Review — Admin" }];

// Leads listed (and given the brands stocked alongside them); the counts are complete
const LEADS_SHOWN = 100;
// "Research next" queues this many leads at a time
const RESEARCH_BATCH = 10;

type Match = "strong" | "name" | "unsure";

// A suggestion whose domain carries the store's name and that came from OpenStreetMap or a
// confident search is a strong match, safe to accept in bulk
function websiteMatch(s: WebsiteSuggestion): Match {
  const named = websiteMatchesName(s.name, s.suggested_website_url);
  if (named && (s.source === "osm" || s.confidence === "high")) return "strong";
  return named ? "name" : "unsure";
}

const MATCH_ORDER: Record<Match, number> = { strong: 0, name: 1, unsure: 2 };

export async function loader({ context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const env = getEnv(context);
  const [closeCalls, closeCallCount, leads, autoPublished, rejected, websites] = await Promise.all([
    getCloseCallBrands(context),
    countCloseCallBrands(context),
    loadPendingLeads(env, LEADS_SHOWN),
    getAutoPublishedBrands(context),
    getRejectedBrands(context),
    getWebsiteSuggestions(context),
  ]);
  const waiting = leads.filter((l) => l.lead.level !== "set_aside");
  const setAside = leads.filter((l) => l.lead.level === "set_aside");
  const sites = websites
    .map((s) => ({ ...s, match: websiteMatch(s) }))
    .sort((a, b) => MATCH_ORDER[a.match] - MATCH_ORDER[b.match]);
  return {
    closeCalls, closeCallCount,
    waiting: waiting.slice(0, LEADS_SHOWN).map((l) => ({
      id: l.id, name: l.name, store_count: l.store_count, us_store_count: l.us_store_count, ranked: l.ranked, lead: l.lead,
      tried: l.enriched_at !== null,
    })),
    waitingCount: waiting.length,
    unranked: waiting.filter((l) => !l.ranked).length,
    // What "Research next" would queue: ranked, never tried (queueBrandResearch's filter)
    researchable: waiting.filter((l) => l.ranked && l.enriched_at === null).length,
    strongLeads: waiting.filter((l) => l.lead.level === "strong").length,
    setAside: setAside.map((l) => ({ id: l.id, name: l.name, store_count: l.store_count, ranked: l.ranked, reason: l.lead.reason })),
    autoPublished, rejected, websites: sites,
    // Passed down: the component can't import worker modules into the client bundle
    bands: { publishAt: PUBLISH_AT, rejectBelow: REJECT_BELOW },
    researchDaily: dailyResearchLimit(env),
    researchBatch: RESEARCH_BATCH,
  };
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const env = getEnv(context);
  const form = await request.formData();
  const id = Number(form.get("id"));
  switch (form.get("_action")) {
    case "publish_brand": await publishRejectedBrand(context, id); break;
    case "publish_pending": await publishPendingBrand(context, id); break;
    case "reject_pending": await rejectBrandInReview(context, id); break;
    case "accept_website": await acceptSuggestedWebsite(context, id); break;
    case "dismiss_website": await dismissSuggestedWebsite(context, id); break;
    case "accept_strong_websites": {
      // Re-checked here, so only what the page called a strong match is accepted
      const strong = (await getWebsiteSuggestions(context)).filter((s) => websiteMatch(s) === "strong");
      for (const s of strong) await acceptSuggestedWebsite(context, s.id);
      return { ok: true, message: `Accepted ${strong.length} website${strong.length === 1 ? "" : "s"}; their stores are scraped for brands on the next run.` };
    }
    case "reject_set_aside": {
      const leads = await loadPendingLeads(env);
      const n = await rejectSetAside(env, leads.filter((l) => l.lead.level === "set_aside").map((l) => l.id));
      return { ok: true, message: `Rejected ${n} set-aside name${n === 1 ? "" : "s"}. They're listed under rejected brands if you need one back.` };
    }
    case "rank_leads": {
      // Recounts every pending brand, not only the changed ones (well over 100k rows read on
      // production), so only on request
      await rankPendingBrands(env, { full: true });
      return { ok: true, message: "Ranked every waiting brand again." };
    }
    case "queue_research": {
      const { queued, names } = await queueBrandResearch(env, RESEARCH_BATCH);
      return {
        ok: true,
        message: queued
          ? `Researching ${queued}: ${names.join(", ")}. Each one moves to "Your call", gets published or gets rejected as it finishes; reload in a few minutes.`
          : "Nothing left to research.",
      };
    }
    case "research_brand": {
      // One AI call with web search; publishes, holds as a close call, rejects or merges the brand
      const brand = await getBrandById(context, id);
      if (!brand) throw new Response("Not Found", { status: 404 });
      try {
        const r = await enrichBrand(brand, env);
        return { ok: true, message: `${brand.name}: ${r.outcome === "held" ? "close call" : r.outcome} (${r.detail})` };
      } catch (err) {
        return { ok: false, message: `${brand.name}: failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    default: throw new Response("Bad Request", { status: 400 });
  }
  return { ok: true };
}

const muted = { color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1rem" } as const;
const small = { padding: "0.25rem 0.75rem" } as const;

function ScoreBadge({ score, bands }: { score: number | null; bands: { publishAt: number; rejectBelow: number } }) {
  if (score === null) return <span className="badge badge--skipped">No score</span>;
  const tone = score >= bands.publishAt ? "success" : score < bands.rejectBelow ? "error" : "manual";
  return <span className={`badge badge--${tone}`} title="Fit score from research, 0 to 100">{score}</span>;
}

const LEAD_TONE = { strong: "success", some: "manual", weak: "skipped", set_aside: "skipped" } as const;

function Links({ website, instagram }: { website: string | null; instagram?: string | null }) {
  const site = hostOf(website);
  const ig = instagram ? instagram.replace(/^https?:\/\/(www\.)?instagram\.com\//, "@").replace(/\/$/, "") : null;
  if (!site && !ig) return null;
  return (
    <div style={{ fontSize: "0.7rem", display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
      {site && <a href={website!} target="_blank" rel="noopener noreferrer">{site}</a>}
      {ig && <a href={instagram!} target="_blank" rel="noopener noreferrer">{ig}</a>}
    </div>
  );
}

export default function AdminReviewPage() {
  const {
    closeCalls, closeCallCount, waiting, waitingCount, unranked, researchable, strongLeads, setAside, autoPublished, rejected, websites,
    bands, researchDaily, researchBatch,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const pendingAction = navigation.formData?.get("_action");
  const researching = pendingAction === "research_brand" ? Number(navigation.formData!.get("id")) : null;
  const strongSites = websites.filter((s) => s.match === "strong").length;

  return (
    <div>
      <h1 style={{ marginBottom: "0.5rem" }}>Review</h1>
      <p style={{ ...muted, marginBottom: "1.5rem" }}>
        {closeCallCount} close call{closeCallCount === 1 ? "" : "s"} need you · {waitingCount} brand{waitingCount === 1 ? "" : "s"} waiting
        for research · {websites.length} suggested website{websites.length === 1 ? "" : "s"}
        {strongSites > 0 && <> ({strongSites} strong match{strongSites === 1 ? "" : "es"})</>}
      </p>

      {actionData && "message" in actionData && (
        <p style={{ color: actionData.ok ? "var(--success)" : "var(--danger)", fontSize: "0.85rem", marginBottom: "1.5rem" }}>
          {actionData.message}
        </p>
      )}

      {/* ── Close calls ─────────────────────────────── */}
      <h2 style={{ marginBottom: "0.5rem" }}>Your call ({closeCallCount})</h2>
      <p style={muted}>
        Researched brands that scored {bands.rejectBelow} to {bands.publishAt - 1} for fit, or that research couldn't score. Brands
        scoring {bands.publishAt} or more were published on their own, and under {bands.rejectBelow} were rejected. Brands at
        US shops first, then highest scores first.
      </p>
      {closeCalls.length === 0 ? (
        <p style={{ ...muted, marginBottom: "3rem" }}>Nothing waiting for you.</p>
      ) : (
        <div className="admin-table-wrap" style={{ marginBottom: "3rem" }}>
          <table className="admin-table">
            <thead>
              <tr><th>Brand</th><th>Fit</th><th>Why</th><th>Seen at</th><th></th></tr>
            </thead>
            <tbody>
              {closeCalls.map((b) => {
                const tags = parseTags(b.tags);
                return (
                  <tr key={b.id}>
                    <td style={{ minWidth: 140 }}>
                      <Link to={`/admin/brands/${b.id}`} className="admin-link">{b.name}</Link>
                      <Links website={b.website_url} instagram={b.instagram_url} />
                    </td>
                    <td><ScoreBadge score={b.fit_score} bands={bands} /></td>
                    <td style={{ fontSize: "0.8rem", maxWidth: 420 }}>
                      {b.review_note && <div>{b.review_note}</div>}
                      {b.sustainability_notes && <div style={{ color: "var(--text-muted)", marginTop: "0.25rem" }}>{b.sustainability_notes}</div>}
                      {tags.length > 0 && <div className="mono" style={{ fontSize: "0.65rem", color: "var(--text-muted)", marginTop: "0.25rem" }}>{tags.join(" · ")}</div>}
                    </td>
                    <td style={{ fontSize: "0.75rem", maxWidth: 200 }}>
                      <span className="mono">{b.store_count}</span>
                      {b.us_store_count > 0 && <> <span className="mono">({b.us_store_count} US)</span></>}
                      {b.store_names && <> · {b.store_names}</>}
                    </td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <Form method="post" style={{ display: "inline-flex", gap: "0.5rem" }}>
                        <input type="hidden" name="id" value={b.id} />
                        <button type="submit" name="_action" value="publish_pending" className="btn" disabled={busy} style={small}>Publish</button>
                        <button type="submit" name="_action" value="reject_pending" className="btn btn--outline" disabled={busy} style={small}>Reject</button>
                      </Form>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Waiting for research ────────────────────── */}
      <h2 style={{ marginBottom: "0.5rem" }}>Waiting for research ({waitingCount})</h2>
      <p style={muted}>
        Found on store websites, hidden until researched. Best leads first: brands stocked at shops that already carry
        Brandmap brands, with strong and some leads at US shops ahead of the rest. {researchDaily > 0
          ? <>The {researchDaily} best are researched each night.</>
          : <>Nightly research is off.</>} Research looks each brand up, fills in its details and scores its fit.
        {strongLeads > 0 && <> {strongLeads} strong lead{strongLeads === 1 ? "" : "s"}.</>}
        {waitingCount > waiting.length && <> Showing the best {waiting.length}.</>} Leads are ranked each night
        {unranked > 0 && <>; {unranked} found since then wait for the next ranking</>}.
      </p>
      {waiting.length > 0 && (
        <Form method="post" style={{ marginBottom: "1rem", display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
          <button type="submit" name="_action" value="queue_research" className="btn" disabled={busy || researchable === 0}>
            {pendingAction === "queue_research" ? "Queueing…"
              : researchable === 0 ? "Nothing ranked to research" : `Research next ${Math.min(researchBatch, researchable)}`}
          </button>
          <button type="submit" name="_action" value="rank_leads" className="btn btn--outline" disabled={busy}
            title="Ranking reads every store and link, a good share of the database's free daily reads, so it runs once a night">
            {pendingAction === "rank_leads" ? "Ranking…" : "Rank again now"}
          </button>
        </Form>
      )}
      {waiting.length === 0 ? (
        <p style={{ ...muted, marginBottom: "3rem" }}>Nothing waiting.</p>
      ) : (
        <div className="admin-table-wrap" style={{ marginBottom: "3rem", maxHeight: 520, overflowY: "auto" }}>
          <table className="admin-table">
            <thead>
              <tr><th>Brand</th><th>Lead</th><th>Why</th><th>Stores</th><th></th></tr>
            </thead>
            <tbody>
              {waiting.map((b) => (
                <tr key={b.id}>
                  <td><Link to={`/admin/brands/${b.id}`} className="admin-link">{b.name}</Link></td>
                  <td><span className={`badge badge--${LEAD_TONE[b.lead.level]}`}>{b.lead.level}</span></td>
                  <td style={{ fontSize: "0.8rem", maxWidth: 420 }}>
                    {b.lead.reason}
                    {b.tried && <div style={{ color: "var(--text-muted)" }}>Researched once with no usable answer.</div>}
                  </td>
                  <td className="mono" title={b.ranked ? undefined : "Counted at the next ranking"}>
                    {b.ranked ? b.store_count : "–"}{b.ranked && b.us_store_count > 0 && <> ({b.us_store_count} US)</>}
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <Form method="post">
                      <input type="hidden" name="id" value={b.id} />
                      <button type="submit" name="_action" value="research_brand" className="btn btn--outline"
                        disabled={busy} style={small}>
                        {researching === b.id ? "Researching…" : "Research now"}
                      </button>
                    </Form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Set aside ───────────────────────────────── */}
      {setAside.length > 0 && (
        <details style={{ marginBottom: "3rem" }}>
          <summary style={{ cursor: "pointer" }}><h2 style={{ display: "inline" }}>Set aside ({setAside.length})</h2></summary>
          <p style={{ ...muted, marginTop: "0.5rem" }}>
            Names that aren't brands: categories, gift cards and sale pages, garbled store-page text. They're never researched.
          </p>
          <Form method="post" style={{ marginBottom: "1rem" }}>
            <button type="submit" name="_action" value="reject_set_aside" className="btn btn--outline" disabled={busy}>
              Reject all {setAside.length}
            </button>
          </Form>
          <div className="admin-table-wrap" style={{ maxHeight: 360, overflowY: "auto" }}>
            <table className="admin-table">
              <thead><tr><th>Name</th><th>Why</th><th>Stores</th></tr></thead>
              <tbody>
                {setAside.map((b) => (
                  <tr key={b.id}>
                    <td><Link to={`/admin/brands/${b.id}`} className="admin-link">{b.name}</Link></td>
                    <td style={{ fontSize: "0.8rem" }}>{b.reason}</td>
                    <td className="mono" title={b.ranked ? undefined : "Counted at the next ranking"}>{b.ranked ? b.store_count : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      {/* ── Published automatically ─────────────────── */}
      <details style={{ marginBottom: "3rem" }}>
        <summary style={{ cursor: "pointer" }}><h2 style={{ display: "inline" }}>Published automatically, last 14 days ({autoPublished.length})</h2></summary>
        <p style={{ ...muted, marginTop: "0.5rem" }}>
          Research scored these {bands.publishAt} or more and published them. Unpublishing one hides it and keeps its store links.
        </p>
        {autoPublished.length === 0 ? (
          <p style={muted}>None yet.</p>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead><tr><th>Brand</th><th>Fit</th><th>Why</th><th></th></tr></thead>
              <tbody>
                {autoPublished.map((b) => (
                  <tr key={b.id}>
                    <td>
                      <Link to={`/admin/brands/${b.id}`} className="admin-link">{b.name}</Link>
                      <Links website={b.website_url} />
                    </td>
                    <td><ScoreBadge score={b.fit_score} bands={bands} /></td>
                    <td style={{ fontSize: "0.8rem", maxWidth: 420 }}>{b.review_note ?? "—"}</td>
                    <td>
                      <Form method="post">
                        <input type="hidden" name="id" value={b.id} />
                        <button type="submit" name="_action" value="reject_pending" className="btn btn--outline" disabled={busy} style={small}>Unpublish</button>
                      </Form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </details>

      {/* ── Rejected ────────────────────────────────── */}
      <details style={{ marginBottom: "3rem" }}>
        <summary style={{ cursor: "pointer" }}><h2 style={{ display: "inline" }}>Rejected brands ({rejected.length})</h2></summary>
        <p style={{ ...muted, marginTop: "0.5rem" }}>
          Held back as fast fashion, mass-market, not a brand at all, or by you. Publishing one overrides that and restores its store links.
        </p>
        {rejected.length === 0 ? (
          <p style={muted}>Nothing rejected.</p>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr><th>Brand</th><th>Fit</th><th>Reason</th><th>Seen at</th><th></th></tr>
              </thead>
              <tbody>
                {rejected.map((b) => (
                  <tr key={b.id}>
                    <td>
                      <Link to={`/admin/brands/${b.id}`} className="admin-link">{b.name}</Link>
                      <Links website={b.website_url} />
                    </td>
                    <td>{b.fit_score !== null && <ScoreBadge score={b.fit_score} bands={bands} />}</td>
                    <td style={{ fontSize: "0.8rem", maxWidth: 320 }}>{b.review_note ?? "—"}</td>
                    <td style={{ fontSize: "0.75rem", maxWidth: 220 }}>{b.store_names ?? "—"}</td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <Form method="post">
                        <input type="hidden" name="id" value={b.id} />
                        <button type="submit" name="_action" value="publish_brand" className="btn btn--outline" disabled={busy} style={small}>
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
      </details>

      {/* ── Store websites ──────────────────────────── */}
      <h2 style={{ marginBottom: "0.5rem" }}>Suggested store websites ({websites.length})</h2>
      <p style={muted}>
        Found on OpenStreetMap or by web search. Strong matches first: the domain carries the store's name and the source was
        OpenStreetMap or a confident search. Accepted websites are scraped for brands on the next run.
      </p>
      {strongSites > 0 && (
        <Form method="post" style={{ marginBottom: "1rem" }}>
          <button type="submit" name="_action" value="accept_strong_websites" className="btn" disabled={busy}>
            Accept the {strongSites} strong match{strongSites === 1 ? "" : "es"}
          </button>
        </Form>
      )}
      {websites.length === 0 ? (
        <p style={{ color: "var(--text-muted)" }}>Nothing to review.</p>
      ) : (
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr><th>Store</th><th>Suggested website</th><th>Check</th><th>Carries</th><th></th></tr>
            </thead>
            <tbody>
              {websites.map((s) => (
                <tr key={s.id}>
                  <td>
                    <Link to={`/admin/stores/${s.id}`} className="admin-link">{s.name}</Link>
                    <div style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>{[s.city, s.country].filter(Boolean).join(", ")}</div>
                  </td>
                  <td style={{ fontSize: "0.8rem", wordBreak: "break-all" }}>
                    <a href={s.suggested_website_url} target="_blank" rel="noopener noreferrer">{s.suggested_website_url}</a>
                  </td>
                  <td style={{ fontSize: "0.7rem", whiteSpace: "nowrap" }}>
                    <span className={`badge badge--${s.match === "strong" ? "success" : s.match === "name" ? "manual" : "skipped"}`}>
                      {s.match === "strong" ? "Strong" : s.match === "name" ? "Name matches" : "Check it"}
                    </span>
                    <div style={{ color: "var(--text-muted)", marginTop: "0.25rem" }}>
                      {s.source === "osm" ? "OpenStreetMap" : s.source === "ai" ? `Search, ${s.confidence ?? "medium"} confidence` : "Source not recorded"}
                      {s.match === "unsure" && <> · domain doesn't carry the name</>}
                    </div>
                  </td>
                  <td style={{ fontSize: "0.75rem", maxWidth: 220 }}>
                    <span className="mono">{s.brand_count}</span> {s.brand_names && <>· {s.brand_names}</>}
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <Form method="post" style={{ display: "inline-flex", gap: "0.5rem" }}>
                      <input type="hidden" name="id" value={s.id} />
                      <button type="submit" name="_action" value="accept_website" className="btn" disabled={busy} style={small}>Accept</button>
                      <button type="submit" name="_action" value="dismiss_website" className="btn btn--outline" disabled={busy} style={small}>Dismiss</button>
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
