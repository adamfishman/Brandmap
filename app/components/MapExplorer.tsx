import { lazy, Suspense, useEffect, useState } from "react";
import type { MapBrand, MapStore } from "~/lib/types";

const MapExplorerInner = lazy(() => import("./MapExplorerInner"));

interface Props {
  stores: MapStore[];
  brands: MapBrand[];
  // The admin map: popups label the brands as unconfirmed and link to the store's edit page
  unconfirmed?: boolean;
}

export default function MapExplorer({ stores, brands, unconfirmed }: Props) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  if (!mounted) {
    return <div className="map-explorer"><div className="map-explorer__map" /></div>;
  }

  return (
    <Suspense fallback={<div className="map-explorer"><div className="map-explorer__map" /></div>}>
      <MapExplorerInner stores={stores} brands={brands} unconfirmed={unconfirmed} />
    </Suspense>
  );
}
