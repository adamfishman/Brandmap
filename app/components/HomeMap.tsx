import { lazy, Suspense, useEffect, useState } from "react";
import type { HomeCity } from "~/lib/db.server";

const HomeMapInner = lazy(() => import("./HomeMapInner"));

interface Props {
  cities: HomeCity[];
  selected: HomeCity | null;
  onSelect: (city: HomeCity) => void;
}

// Leaflet needs the browser, so the server and first render draw an empty map box
export default function HomeMap(props: Props) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  if (!mounted) return <div className="home-map__canvas" />;

  return (
    <Suspense fallback={<div className="home-map__canvas" />}>
      <HomeMapInner {...props} />
    </Suspense>
  );
}
