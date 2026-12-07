// The site's own static files (styles and scripts), kept in memory and served by the Worker.
//
// Speed (健康檢查 2026-12-07): every page links a file as /assets/<name>?v=<hash of its content>. A browser keeps that
// address for a year, so a page view after the first one fetches no script or style at all; a deploy that changes a
// file changes its hash, and with it the address, so the new version shows at once (the pages themselves are never cached).
// A request without ?v, or with another version's hash (a deploy in progress), still gets the file but must revalidate.
import { SITE_CSS } from "./css";
import { COMMON_JS } from "./common";
import { ME_JS } from "./me";
import { ADMIN_JS } from "./admin";
import { NOTES_JS, SHARE_JS, SOCIAL_JS } from "./notes";

/** The one-line script of the sign-in relay page (returns to the App). */
export const RELAY_JS = 'location.replace(document.getElementById("back").href);\n';

const JS = "text/javascript; charset=utf-8";
const FILES: Readonly<Record<string, readonly [body: string, type: string]>> = {
  "/assets/site.css": [SITE_CSS, "text/css; charset=utf-8"],
  "/assets/common.js": [COMMON_JS, JS],
  "/assets/me.js": [ME_JS, JS],
  "/assets/admin.js": [ADMIN_JS, JS],
  "/assets/notifications.js": [NOTES_JS, JS],
  "/assets/share.js": [SHARE_JS, JS],
  "/assets/social.js": [SOCIAL_JS, JS],
  "/assets/relay.js": [RELAY_JS, JS],
};

export const ASSET_PATHS = Object.keys(FILES);

/** Two FNV-1a passes (64 bits, hex): a content fingerprint, not a security feature. */
function fingerprint(s: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    a = Math.imul(a ^ ch, 0x01000193);
    b = Math.imul(b ^ ch, 0x85ebca6b) + i;
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

const versions = new Map<string, string>();
function versionOf(path: string): string | null {
  const f = FILES[path];
  if (!f) return null;
  let v = versions.get(path);
  if (!v) {
    v = fingerprint(f[0]);
    versions.set(path, v);
  }
  return v;
}

/** The address a page should link: the path with its content version. Unknown paths are returned unchanged. */
export function assetUrl(path: string): string {
  const v = versionOf(path);
  return v ? `${path}?v=${v}` : path;
}

export interface AssetResponse {
  status: 200 | 304;
  body: string | null;
  headers: Record<string, string>;
}

/** What to answer for GET <path>?v=<version>; null when there is no such file. */
export function serveAsset(path: string, version: string | undefined, ifNoneMatch: string | undefined): AssetResponse | null {
  const f = FILES[path];
  const v = versionOf(path);
  if (!f || !v) return null;
  const etag = `"${v}"`;
  const headers: Record<string, string> = {
    "content-type": f[1],
    etag,
    // Only the address that carries this very content may be kept for good.
    "cache-control": version === v ? "public, max-age=31536000, immutable" : "no-cache",
  };
  if (ifNoneMatch && ifNoneMatch.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) return { status: 304, body: null, headers };
  return { status: 200, body: f[0], headers };
}
