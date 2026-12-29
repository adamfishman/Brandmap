import { useLoaderData } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import { getUnconfirmedMapData } from "~/lib/db.server";
import MapExplorer from "~/components/MapExplorer";

export const meta: MetaFunction = () => [{ title: "Unconfirmed map — Admin" }];

export async function loader({ request, context }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  return getUnconfirmedMapData(context);
}

export default function AdminUnconfirmedMap() {
  const { stores, brands } = useLoaderData<typeof loader>();

  return (
    <div>
      <h1 style={{ marginBottom: "0.5rem" }}>Unconfirmed brand links</h1>
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1rem" }}>
        Shops linked to a brand by a scrape, not yet confirmed. Shops without coordinates aren't shown.
      </p>
      <div className="admin-map">
        <MapExplorer stores={stores} brands={brands} unconfirmed />
      </div>
    </div>
  );
}
