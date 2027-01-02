import type { LinkPair, MapBrand, MapStore } from "~/lib/types";

// Map data less these brand-store links, then less the stores and brands left with none
export function withoutLinks(
  { stores, brands }: { stores: MapStore[]; brands: MapBrand[] },
  links: LinkPair[],
): { stores: MapStore[]; brands: MapBrand[] } {
  const gone = new Set(links.map(([brand, store]) => `${brand}:${store}`));
  const left = stores
    .map((s) => {
      const brandIds = s.brandIds.filter((id) => !gone.has(`${id}:${s.id}`));
      return brandIds.length === s.brandIds.length ? s : { ...s, brandIds };
    })
    .filter((s) => s.brandIds.length > 0);
  const used = new Set(left.flatMap((s) => s.brandIds));
  return { stores: left, brands: brands.filter((b) => used.has(b.id)) };
}
