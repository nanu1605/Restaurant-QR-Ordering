/**
 * The website's own addresses (docs/DECISIONS.md W-13), in a module of their own with nothing for
 * the browser alone, so the proxy can use them too (src/proxy.ts, W-24).
 */

/** A website address without the /hi of a Hindi page. */
export const withoutHindi = (pathname: string) => pathname.replace(/^\/hi(?=\/|$)/, '') || '/';

/** The website's own pages, also under /hi: home, its sections, sign-up and the policies. */
export function isWebsitePath(pathname: string) {
  return /^\/(features|pricing|demo|contact|signup(\/verify)?|terms|privacy|refund|shipping)?$/.test(
    withoutHindi(pathname),
  );
}
