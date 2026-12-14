import { useEffect, useState } from "react";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction, ShouldRevalidateFunctionArgs } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import { getEnv } from "~/load-context";
import { hostOf } from "~/lib/url";
import { pairKey } from "~/lib/match";
import { AUTO_MERGES_PER_RUN, applyAutoPlan, dismissPair, loadDuplicatePlan, mergeStatements, type Pair, type Side } from "../../worker/duplicates";

export const meta: MetaFunction = () => [{ title: "Duplicates — Admin" }];

// Pairs shown per list; the counts above them are complete. The auto list shows everything
// the next run would merge, so no pair is merged unseen.
const SHOWN = 100;

export async function loader({ context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const env = getEnv(context);
  const [plan, recent] = await Promise.all([
    loadDuplicatePlan(env),
    env.DB.prepare(`
      SELECT m.id, m.kind, m.tier, m.method, m.created_at, m.loser_id, m.survivor_id,
        json_extract(m.snapshot, CASE m.kind WHEN 'store' THEN '$.store.name' ELSE '$.brand.name' END) AS loser_name,
        CASE m.kind WHEN 'store' THEN (SELECT name FROM stores WHERE id = m.survivor_id)
          ELSE (SELECT name FROM brands WHERE id = m.survivor_id) END AS survivor_name
      FROM merges m ORDER BY m.id DESC LIMIT 20
    `).all<{ id: number; kind: string; tier: string; method: string; created_at: string; loser_id: number; survivor_id: number; loser_name: string; survivor_name: string | null }>(),
  ]);
  const tiers = (pairs: Pair[]) => Object.entries(pairs.reduce<Record<string, number>>((acc, p) => {
    acc[p.tier] = (acc[p.tier] ?? 0) + 1;
    return acc;
  }, {})).sort();
  return {
    counts: {
      auto: plan.auto.length, review: plan.review.length, rejects: plan.rejects.length, textFixes: plan.textFixes.length,
      autoTiers: tiers(plan.auto), reviewTiers: tiers(plan.review),
    },
    auto: plan.auto.slice(0, AUTO_MERGES_PER_RUN),
    // Passed down rather than imported by the component: worker/duplicates reaches server-only
    // modules (the scraper, geo.server), which the client bundle can't include
    perRun: AUTO_MERGES_PER_RUN,
    review: plan.review.slice(0, SHOWN),
    rejects: plan.rejects.slice(0, SHOWN),
    textFixes: plan.textFixes.slice(0, 20),
    recent: recent.results,
  };
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const env = getEnv(context);
  const form = await request.formData();
  const kind = form.get("kind") === "brand" ? "brand" : "store";
  const survivor = Number(form.get("survivor_id"));
  const loser = Number(form.get("loser_id"));

  switch (form.get("_action")) {
    case "run_auto": {
      const r = await applyAutoPlan(env, await loadDuplicatePlan(env));
      return {
        ok: true,
        message: `Fixed text on ${r.textFixes}, rejected ${r.rejected} garbled brand${r.rejected === 1 ? "" : "s"}, merged ${r.merged} pair${r.merged === 1 ? "" : "s"}.`
          + (r.remaining ? ` ${r.remaining} left: run it again.` : ""),
      };
    }
    case "merge": {
      if (!Number.isInteger(survivor) || !Number.isInteger(loser) || survivor === loser) throw new Response("Bad Request", { status: 400 });
      // Both must still be live: a scrape or another merge may have changed them since the page loaded
      const table = kind === "store" ? "stores" : "brands";
      const live = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE id IN (?, ?) AND merged_into_id IS NULL
        ${kind === "store" ? "AND active = 1" : ""}`).bind(survivor, loser).first<{ n: number }>();
      if (live?.n !== 2) return { ok: false, message: "One of these was already merged or removed; the list is refreshed." };
      await env.DB.batch(mergeStatements(env.DB, {
        kind, tier: String(form.get("tier") || "manual"), reason: String(form.get("reason") || "merged by an admin"),
        survivor: { id: survivor }, loser: { id: loser },
      }, "admin"));
      return { ok: true, message: `Merged ${kind} ${loser} into ${survivor}.`, done: { pair: pairKey(kind, survivor, loser), gone: `${kind}:${loser}` } };
    }
    case "dismiss": {
      if (!Number.isInteger(survivor) || !Number.isInteger(loser)) throw new Response("Bad Request", { status: 400 });
      await dismissPair(env, kind, survivor, loser);
      return { ok: true, message: "Marked as not duplicates; this pair won't be offered again.", done: { pair: pairKey(kind, survivor, loser), gone: null } };
    }
    default: throw new Response("Bad Request", { status: 400 });
  }
}

// A merge or dismiss changes one pair, and the page hides it (and any other pair with the
// merged-away row) without re-running the whole plan; the action already checked both rows
// were live. A refused merge, a run and a plain visit reload the plan.
export function shouldRevalidate({ formData, actionResult, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs): boolean {
  const done = formData?.get("_action");
  if ((done === "merge" || done === "dismiss") && actionResult?.ok) return false;
  return defaultShouldRevalidate;
}

const muted = { color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1rem" } as const;

function SideCell({ kind, side }: { kind: string; side: Side }) {
  return (
    <div>
      <Link to={`/admin/${kind === "store" ? "stores" : "brands"}/${side.id}`} className="admin-link">{side.name}</Link>
      <div style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>
        #{side.id} · {side.where || "—"} · {side.links} link{side.links === 1 ? "" : "s"}
        {side.website && <> · {hostOf(side.website) ?? side.website}</>}
      </div>
    </div>
  );
}

// "all": merge either way or dismiss (review queue); "dismiss": only "Not duplicates", so a
// wrong automatic pair can be kept out of the next run
type Actions = "all" | "dismiss" | "none";

function PairRow({ pair, actions }: { pair: Pair; actions: Actions }) {
  const hidden = (
    <>
      <input type="hidden" name="kind" value={pair.kind} />
      <input type="hidden" name="tier" value={pair.tier} />
      <input type="hidden" name="reason" value={pair.reason} />
    </>
  );
  return (
    <tr>
      <td className="mono" style={{ fontSize: "0.75rem" }}>{pair.tier}</td>
      <td><SideCell kind={pair.kind} side={pair.survivor} /></td>
      <td><SideCell kind={pair.kind} side={pair.loser} /></td>
      <td style={{ fontSize: "0.75rem", maxWidth: 240 }}>{pair.reason}</td>
      {actions !== "none" && (
        <td style={{ whiteSpace: "nowrap" }}>
          {actions === "all" && (
            <>
              <Form method="post" style={{ display: "inline-flex", gap: "0.4rem" }}>
                {hidden}
                <input type="hidden" name="survivor_id" value={pair.survivor.id} />
                <input type="hidden" name="loser_id" value={pair.loser.id} />
                <button type="submit" name="_action" value="merge" className="btn" style={{ padding: "0.25rem 0.6rem" }}
                  title="Keep the left one">Merge →left</button>
              </Form>{" "}
            </>
          )}
          <Form method="post" style={{ display: "inline-flex", gap: "0.4rem" }}>
            {hidden}
            <input type="hidden" name="survivor_id" value={pair.loser.id} />
            <input type="hidden" name="loser_id" value={pair.survivor.id} />
            {actions === "all" && (
              <button type="submit" name="_action" value="merge" className="btn btn--outline" style={{ padding: "0.25rem 0.6rem" }}
                title="Keep the right one">Merge →right</button>
            )}
            <button type="submit" name="_action" value="dismiss" className="btn btn--outline" style={{ padding: "0.25rem 0.6rem" }}>
              Not duplicates
            </button>
          </Form>
        </td>
      )}
    </tr>
  );
}

function PairTable({ pairs, actions }: { pairs: Pair[]; actions: Actions }) {
  return (
    <div className="admin-table-wrap" style={{ marginBottom: "3rem", maxHeight: 560, overflowY: "auto" }}>
      <table className="admin-table">
        <thead>
          <tr><th>Tier</th><th>Keep</th><th>Merge away</th><th>Why</th>{actions !== "none" && <th></th>}</tr>
        </thead>
        <tbody>
          {pairs.map((p) => <PairRow key={`${p.kind}-${p.survivor.id}-${p.loser.id}`} pair={p} actions={actions} />)}
        </tbody>
      </table>
    </div>
  );
}

export default function AdminDuplicatesPage() {
  const { counts, auto: loadedAuto, review: loadedReview, rejects, textFixes, recent, perRun } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  // Pairs merged or dismissed since the plan was loaded, and rows merged away
  const [handled, setHandled] = useState<{ pairs: string[]; gone: string[] }>({ pairs: [], gone: [] });
  const done = actionData && "done" in actionData ? actionData.done : undefined;
  useEffect(() => {
    if (done) setHandled((h) => ({ pairs: [...h.pairs, done.pair], gone: done.gone ? [...h.gone, done.gone] : h.gone }));
  }, [done]);
  // A fresh plan already leaves them out
  useEffect(() => setHandled({ pairs: [], gone: [] }), [loadedAuto, loadedReview]);
  const visible = (pairs: Pair[]) => pairs.filter((p) => !handled.pairs.includes(pairKey(p.kind, p.survivor.id, p.loser.id))
    && !handled.gone.includes(`${p.kind}:${p.survivor.id}`) && !handled.gone.includes(`${p.kind}:${p.loser.id}`));
  const auto = visible(loadedAuto);
  const review = visible(loadedReview);
  const autoCount = counts.auto - (loadedAuto.length - auto.length);
  const reviewCount = counts.review - (loadedReview.length - review.length);
  const navigation = useNavigation();
  const running = navigation.formData?.get("_action") === "run_auto";
  const tierList = (t: [string, number][]) => t.map(([k, n]) => `${k} ${n}`).join(" · ");

  return (
    <div>
      <h1 style={{ marginBottom: "1.5rem" }}>Duplicates</h1>
      {actionData && (
        <p style={{ color: actionData.ok ? "var(--success)" : "var(--danger)", fontSize: "0.85rem", marginBottom: "1rem" }}>
          {actionData.message}
        </p>
      )}

      <h2 style={{ marginBottom: "0.5rem" }}>Automatic ({autoCount} merges, {counts.rejects} rejects, {counts.textFixes} text fixes)</h2>
      <p style={muted}>
        Safe enough to run without looking at each one: same name and city (S1), a store with no city when only one
        store of that name is in the country (S3), brands spelled the same apart from spacing and punctuation (B1),
        garbled brand names with no twin (B2), and names or cities with HTML entities or broken characters.
        Merged rows are kept, inactive, and their pages redirect to the row they were merged into.
        Each run merges up to {perRun} pairs, the ones listed below. "Not duplicates" keeps a wrong pair out of every run.
        {counts.autoTiers.length > 0 && <> By tier: {tierList(counts.autoTiers)}.</>}
      </p>
      <Form method="post" style={{ marginBottom: "1rem" }}>
        <button type="submit" name="_action" value="run_auto" className="btn" disabled={running || (autoCount + counts.rejects + counts.textFixes) === 0}>
          {running ? "Running…" : "Run auto-merge"}
        </button>
      </Form>
      {auto.length > 0 && <PairTable pairs={auto} actions="dismiss" />}
      {rejects.length > 0 && (
        <p style={muted}>Garbled brands to reject: {rejects.map((r) => r.name).join(", ")}</p>
      )}
      {textFixes.length > 0 && (
        <p style={muted}>
          Text fixes{counts.textFixes > textFixes.length ? ` (first ${textFixes.length})` : ""}:{" "}
          {textFixes.map((f) => `${f.kind} #${f.id} → ${f.name}`).join("; ")}
        </p>
      )}

      <h2 style={{ marginBottom: "0.5rem" }}>Needs a look ({reviewCount})</h2>
      <p style={muted}>
        Probably the same, but not certain: same name and city in different states or prefectures (R-region),
        same place under two city names (R-city), a store with no city where
        several branches could be it (R-nocity), same website and city with one name inside the other (R-site),
        brands with the same name but different websites (R-brand), stores a scrape couldn't tell apart
        (R-scrape), and stores OpenStreetMap places at the same shop (R-osm). "Not duplicates" hides a pair for good.
        {counts.reviewTiers.length > 0 && <> By tier: {tierList(counts.reviewTiers)}.</>}
        {reviewCount > review.length && <> Showing the first {review.length}.</>}
      </p>
      {review.length === 0 ? <p style={{ ...muted, marginBottom: "3rem" }}>Nothing to review.</p> : <PairTable pairs={review} actions="all" />}

      <h2 style={{ marginBottom: "0.5rem" }}>Recent merges</h2>
      {recent.length === 0 ? (
        <p style={muted}>None yet.</p>
      ) : (
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead><tr><th>When</th><th>Kind</th><th>Tier</th><th>Merged away</th><th>Into</th><th>By</th></tr></thead>
            <tbody>
              {recent.map((m) => (
                <tr key={m.id}>
                  <td className="mono" style={{ fontSize: "0.75rem" }}>{m.created_at}</td>
                  <td>{m.kind}</td>
                  <td className="mono">{m.tier}</td>
                  <td>{m.loser_name} <span style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>#{m.loser_id}</span></td>
                  <td>
                    <Link to={`/admin/${m.kind === "store" ? "stores" : "brands"}/${m.survivor_id}`} className="admin-link">
                      {m.survivor_name ?? `#${m.survivor_id}`}
                    </Link>
                  </td>
                  <td>{m.method}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
