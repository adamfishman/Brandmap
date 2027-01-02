import { useEffect, useMemo, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction, ShouldRevalidateFunctionArgs } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import { getUnconfirmedMapData, reviewLinks } from "~/lib/db.server";
import { withoutLinks } from "~/lib/map-links";
import type { LinkPair } from "~/lib/types";
import MapExplorer from "~/components/MapExplorer";

export const meta: MetaFunction = () => [{ title: "Unconfirmed map — Admin" }];

export async function loader({ request, context }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  return getUnconfirmedMapData(context);
}

// The page takes reviewed links off the map itself; loading it all again (over 1 MB) for each
// click would be slow
export function shouldRevalidate({ formMethod, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  return formMethod === "POST" ? false : defaultShouldRevalidate;
}

function parseLinks(value: FormDataEntryValue | null): LinkPair[] | null {
  try {
    const links: unknown = JSON.parse(String(value));
    const valid = Array.isArray(links) && links.length > 0
      && links.every((l) => Array.isArray(l) && l.length === 2 && l.every((id) => Number.isInteger(id) && id > 0));
    return valid ? (links as LinkPair[]) : null;
  } catch {
    return null;
  }
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const form = await request.formData();
  const decision = form.get("decision");
  const links = parseLinks(form.get("links"));
  if (!links || (decision !== "confirmed" && decision !== "removed")) throw new Response("Bad Request", { status: 400 });
  await reviewLinks(context, links, decision);
  return { links };
}

export default function AdminUnconfirmedMap() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [reviewed, setReviewed] = useState<LinkPair[]>([]);
  useEffect(() => {
    if (fetcher.data) setReviewed((prev) => [...prev, ...fetcher.data!.links]);
  }, [fetcher.data]);
  const { stores, brands } = useMemo(() => withoutLinks(data, reviewed), [data, reviewed]);

  return (
    <div>
      <h1 style={{ marginBottom: "0.5rem" }}>Unconfirmed brand links</h1>
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1rem" }}>
        Shops linked to a brand by a scrape, not yet confirmed. Click a shop to confirm or remove its brands, or pick
        one brand to confirm all its shops. Shops without coordinates aren't shown.
      </p>
      <div className="admin-map">
        <MapExplorer stores={stores} brands={brands} review={{
          busy: fetcher.state !== "idle",
          decide: (links, decision) => fetcher.submit({ decision, links: JSON.stringify(links) }, { method: "post" }),
        }} />
      </div>
    </div>
  );
}
