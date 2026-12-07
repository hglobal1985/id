// Small tools shared by every list: opaque keyset cursors, LIKE escaping, and splitting id lists for D1.
import { base64url, base64urlDecode, utf8 } from "./crypto";

/** A cursor is a short JSON array in base64url; callers treat it as opaque. */
export const packCursor = (parts: (string | number)[]): string => base64url(utf8(JSON.stringify(parts)));

/** The array inside a cursor, or null when it is not one of ours. */
export function unpackCursor(s: string): unknown[] | null {
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(base64urlDecode(s)));
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** Escapes what a member typed for use inside LIKE … ESCAPE '\'. */
export const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => "\\" + m);

// D1 allows at most 100 bound parameters per statement.
export const CHUNK = 90;

/** `items` in pieces small enough to bind in one statement. */
export function chunks<T>(items: readonly T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
