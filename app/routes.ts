import type { RouteConfig } from "@react-router/dev/routes";
import { flatRoutes } from "@react-router/fs-routes";

// Keep Remix's flat-file route convention (app/routes/*.tsx)
export default flatRoutes() satisfies RouteConfig;
