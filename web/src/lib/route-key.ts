/**
 * B-18: identity for the page-level error boundary. React Router mints a fresh
 * `location.key` for every `replace` navigation, so keying the boundary by the history
 * entry remounted the whole page whenever the URL query changed (Logs search lost focus
 * after one character). Route identity is the pathname: query-only updates keep the page
 * mounted, while navigating to another route still gets a fresh boundary.
 */
export interface RouteLocationLike {
  pathname: string;
  search?: string;
  hash?: string;
  key?: string;
}

export function routeBoundaryKey(location: RouteLocationLike): string {
  return location.pathname;
}
