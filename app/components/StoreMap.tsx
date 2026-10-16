import { lazy, Suspense, useEffect, useState } from "react";
import type { Store } from "~/lib/types";

const StoreMapInner = lazy(() => import("./StoreMapInner"));

interface Props {
  stores: Array<
    Pick<Store, "id" | "name" | "lat" | "lng" | "address" | "city" | "state_region" | "region_label" | "slug">
      // 0 = the store only carries collabs involving the brand; drawn as a muted pin
      & { mainline?: number }
  >;
}

export default function StoreMap({ stores }: Props) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  if (!mounted) {
    return <div className="map-container" />;
  }

  return (
    <Suspense fallback={<div className="map-container" />}>
      <StoreMapInner stores={stores} />
    </Suspense>
  );
}
