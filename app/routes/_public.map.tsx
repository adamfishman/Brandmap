import { useLoaderData } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { getMapData } from "~/lib/db.server";
import MapExplorer from "~/components/MapExplorer";

export const meta: MetaFunction = () => [
  { title: "Map — Brandmap" },
];

export async function loader({ context }: LoaderFunctionArgs) {
  return getMapData(context);
}

export default function MapPage() {
  const { stores, brands } = useLoaderData<typeof loader>();

  return (
    <div className="map-page">
      <MapExplorer stores={stores} brands={brands} />
    </div>
  );
}
