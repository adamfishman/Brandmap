import { lazy, Suspense, useEffect, useState } from "react";
import type { LinkDecision, LinkPair, MapBrand, MapStore } from "~/lib/types";

const MapExplorerInner = lazy(() => import("./MapExplorerInner"));

// The admin map: popups confirm or remove the store's links and lead to its edit page
export interface LinkReview {
  decide: (links: LinkPair[], decision: LinkDecision) => void;
  busy: boolean;
}

interface Props {
  stores: MapStore[];
  brands: MapBrand[];
  review?: LinkReview;
}

export default function MapExplorer({ stores, brands, review }: Props) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  if (!mounted) {
    return <div className="map-explorer"><div className="map-explorer__map" /></div>;
  }

  return (
    <Suspense fallback={<div className="map-explorer"><div className="map-explorer__map" /></div>}>
      <MapExplorerInner stores={stores} brands={brands} review={review} />
    </Suspense>
  );
}
