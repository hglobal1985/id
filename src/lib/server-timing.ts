// Server-Timing on the service-to-service endpoints (2026-12-08 speed request, ADR 0046): an App can tell the time the
// central server spent from the network time. Only the total time in milliseconds (and whether this was the first request of
// a new Worker instance) is sent or logged; never a member id, a field value, a token or anything from the request body.

/** The service-to-service endpoints that carry the header: [method, path pattern]. */
const SERVICE_PATHS: readonly [string, RegExp][] = [
  ["POST", /^\/v1\/service\/token$/],
  ["POST", /^\/v1\/apps\/[^/]+\/members\/(lookup|resolve-code)$/],
  ["POST", /^\/v1\/apps\/[^/]+\/contacts\/lookup$/],
  ["POST", /^\/v1\/vocab\/suggestions$/],
];

/** Which service endpoint a request is, as a short name without the App id ("token", "members.lookup"…), or null. */
export function serviceRoute(method: string, path: string): string | null {
  for (const [m, re] of SERVICE_PATHS) {
    if (m !== method || !re.test(path)) continue;
    if (path === "/v1/service/token") return "token";
    if (path === "/v1/vocab/suggestions") return "vocab.suggest";
    const tail = path.split("/").slice(-2).join(".");
    return tail;
  }
  return null;
}

/** The header value: total milliseconds, plus a "cold" entry on the first request a new Worker instance serves. */
export function serverTimingValue(ms: number, cold: boolean): string {
  const dur = Math.max(0, Math.round(ms * 10) / 10);
  return cold ? `app;dur=${dur}, cold` : `app;dur=${dur}`;
}
