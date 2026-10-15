import { Link, useFetcher, useMatches } from "react-router";

// Public routes opt into page-specific admin links by exporting
// `handle = { admin: (data) => ({ editHref, rescrapeAction? }) }`.
export interface AdminLinks {
  editHref: string;
  // Admin route action that accepts _action=scrape (brand pages only)
  rescrapeAction?: string;
}

export interface AdminHandle {
  admin?: (data: any) => AdminLinks | null;
}

export default function AdminBar() {
  const matches = useMatches();
  const match = [...matches].reverse().find(m => (m.handle as AdminHandle | undefined)?.admin && m.loaderData);
  const links = match ? (match.handle as AdminHandle).admin!(match.loaderData) : null;

  return (
    <div className="admin-bar">
      <div className="container admin-bar__inner">
        <span className="admin-bar__label">Admin</span>
        <div className="admin-bar__actions">
          {links?.rescrapeAction && <RescrapeButton action={links.rescrapeAction} />}
          {links && <Link to={links.editHref}>Edit in admin</Link>}
          <Link to="/admin">Dashboard →</Link>
        </div>
      </div>
    </div>
  );
}

function RescrapeButton({ action }: { action: string }) {
  const fetcher = useFetcher();
  const started = fetcher.data && "scraped" in fetcher.data;

  return (
    <fetcher.Form method="post" action={action}>
      <input type="hidden" name="_action" value="scrape" />
      <button type="submit" disabled={fetcher.state !== "idle" || started}>
        {fetcher.state !== "idle" ? "Starting…" : started ? "Rescrape started" : "Rescrape"}
      </button>
    </fetcher.Form>
  );
}
