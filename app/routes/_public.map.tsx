import { json } from "@remix-run/cloudflare";
import { useLoaderData } from "@remix-run/react";
import type { LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { getAllBrands, getAllStoresWithBrands } from "~/lib/db.server";
import MapExplorer from "~/components/MapExplorer";

export const meta: MetaFunction = () => [
  { title: "Map — Brandmap" },
];

export async function loader({ context }: LoaderFunctionArgs) {
  const [stores, brands] = await Promise.all([
    getAllStoresWithBrands(context),
    getAllBrands(context),
  ]);
  return json({ stores, brands });
}

export default function MapPage() {
  const { stores, brands } = useLoaderData<typeof loader>();

  return (
    <div className="map-page">
      <MapExplorer stores={stores as any} brands={brands as any} />
    </div>
  );
}
