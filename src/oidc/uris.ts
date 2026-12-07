// Redirect URI and return-path rules (framework-free).

/** Exact string match against the registered list (no prefix or wildcard matching). */
export function matchRegisteredUri(uri: string | undefined, registered: string[]): boolean {
  return typeof uri === "string" && registered.includes(uri);
}

/** A same-origin path to resume after sign-in: "/..." but not "//" or "/\" (which browsers treat as another host). */
export function isSafeReturnPath(path: string): boolean {
  return /^\/(?![/\\])[^\s\\]*$/.test(path) && path.length <= 4096;
}

export function parseUriList(json: string): string[] {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
