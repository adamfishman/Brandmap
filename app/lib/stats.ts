// Stats values the admin stats page needs in the browser too; the queries live in stats.server.ts

export type Range = "30d" | "90d" | "1y" | "all";
export type BrandKind = "curated" | "discovered" | "pending";

export const RANGES: { value: Range; label: string }[] = [
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
  { value: "1y", label: "1 year" },
  { value: "all", label: "All time" },
];
