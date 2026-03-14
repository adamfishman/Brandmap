import { lazy, Suspense, useEffect, useState } from "react";
import type { Brand, StoreWithBrands } from "~/lib/types";

const MapExplorerInner = lazy(() => import("./MapExplorerInner"));

interface Props {
  stores: StoreWithBrands[];
  brands: Brand[];
}

export default function MapExplorer({ stores, brands }: Props) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  if (!mounted) {
    return <div className="map-explorer"><div className="map-explorer__map" /></div>;
  }

  return (
    <Suspense fallback={<div className="map-explorer"><div className="map-explorer__map" /></div>}>
      <MapExplorerInner stores={stores} brands={brands} />
    </Suspense>
  );
}
