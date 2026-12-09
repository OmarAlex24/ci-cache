import { useEffect, useState } from "react";

import type { Range } from "../../../server/types.ts";

// Hash routes, so `pnpm start` serves one index.html and links survive a reload:
//   #/?range=7d                 overview
//   #/repos/926004819?range=7d  repo detail
export type Route = { view: "overview"; range: Range } | { view: "repo"; repoId: number; range: Range };

const RANGES: readonly Range[] = ["24h", "7d", "30d"];

export function parseHash(hash: string): Route {
  const [path = "", query = ""] = hash.replace(/^#/u, "").split("?");
  const rangeParam = new URLSearchParams(query).get("range");
  const range = RANGES.includes(rangeParam as Range) ? (rangeParam as Range) : "7d";
  const repo = /^\/repos\/([1-9][0-9]{0,15})$/u.exec(path);
  return repo ? { view: "repo", repoId: Number(repo[1]), range } : { view: "overview", range };
}

export function hrefFor(route: Route): string {
  const path = route.view === "repo" ? `/repos/${route.repoId}` : "/";
  return `#${path}?range=${route.range}`;
}

export function useRoute(): [Route, (route: Route) => void] {
  const [route, setRoute] = useState(() => parseHash(window.location.hash));
  useEffect(() => {
    const onHash = () => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const navigate = (next: Route) => {
    const href = hrefFor(next);
    if (window.location.hash !== href) window.location.hash = href;
  };
  return [route, navigate];
}
