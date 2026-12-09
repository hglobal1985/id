// Rank badges (ADR 0027, badge sets ADR 0048): which ranks have a badge picture, in which badge set (版本), its version and
// where the artwork sits in the picture. There are several sets (杜杜龍 2026-12-09: 2019_A60_PHOTO (default), 2019_A60_FLAT,
// 2016); every member may pick the set they like (member_badge_sets, changed from any App through /v1/me/badge-set).
// The pictures are kept as uploaded (never recompressed) in R2 under badges/<set>/<rank code>.png, served publicly at
// /badges/<set>/<code>.png. A set without a picture for a rank shows the default set's picture.
import { taipeiIso } from "../lib/time";
import { auditStatement } from "./audit";
import { dropFiles } from "../lib/files";
import { currentRankCode } from "../amway/rank-codes";

/** Pictures are stored as uploaded, so the limit is only there to stop mistakes (a photo of 20 MB). */
export const BADGE_MAX_BYTES = 4 * 1024 * 1024;
export const BADGE_MAX_SIDE = 4000;

export const badgeKey = (set: string, rank: string) => `badges/${set}/${rank}.png`;
const CODE = /^[A-Za-z0-9_]{1,40}$/;
export const isRankCode = (v: unknown): v is string => typeof v === "string" && CODE.test(v);
export const isSetId = isRankCode;

export interface BadgeSet {
  id: string;
  label: string;
  is_default: boolean;
  /** 這套樣式的獎章「真實寬度」要顯示多寬（以 App 獎章基準寬 48 換算；實拍版 34、平面版 40、2016 版 54，杜杜龍 2026-12-09）。 */
  plate_display: number;
}

export interface BadgeRow {
  set_id: string;
  value: string;
  version: number;
  width: number;
  height: number;
  art_top: number;
  art_bottom: number;
  art_left: number;
  art_right: number;
  /** 獎章本身沿著斜邊的真實寬度（圖片像素；0 = 沒量過，當作 art_right − art_left）。 */
  plate_width: number;
  /** 含陰影的範圍（透明度 > 0；-1 = 沒量過，當作和 art_* 一樣）。 */
  full_left: number;
  full_top: number;
  full_right: number;
  full_bottom: number;
}

export interface BadgeInfo {
  badge_url: string;
  badge: { set: string; width: number; height: number; art_top: number; art_bottom: number; art_left: number; art_right: number; plate_width: number; plate_display: number; full_left: number; full_top: number; full_right: number; full_bottom: number; ref_height: number };
}

/** Every badge set with its pictures: the lookup for "this rank in this set" (falling back to the default set). */
export interface BadgeGallery {
  sets: BadgeSet[];
  defaultSet: string;
  rows: Map<string, BadgeRow>; // key `${set}\u0000${rank}`
  refHeight: Map<string, number>; // per set: the tallest picture, so one scale fits every rank of the set
  plateDisplay: Map<string, number>; // per set: how wide the plate is shown (on the App base width 48)
}

const rowKey = (set: string, rank: string) => `${set}\u0000${rank}`;

/** Public address of a badge. The version is part of it: a replaced picture gets a new address, so caches never serve the old one. */
export const badgeUrl = (issuer: string, set: string, rank: string, version: number) => `${issuer}/badges/${set}/${rank}.png?v=${version}`;

export async function loadGallery(db: D1Database): Promise<BadgeGallery> {
  const [s, r] = await db.batch([
    db.prepare("SELECT id, label, is_default, plate_display FROM badge_sets ORDER BY sort_order, id"),
    db.prepare("SELECT set_id, value, version, width, height, art_top, art_bottom, art_left, art_right, plate_width, full_left, full_top, full_right, full_bottom FROM rank_badges"),
  ]);
  const sets = ((s?.results ?? []) as unknown as { id: string; label: string; is_default: number; plate_display: number }[]).map((x) => ({ id: x.id, label: x.label, is_default: x.is_default === 1, plate_display: x.plate_display }));
  const defaultSet = sets.find((x) => x.is_default)?.id ?? sets[0]?.id ?? "";
  const rows = new Map<string, BadgeRow>();
  const refHeight = new Map<string, number>();
  for (const b of (r?.results ?? []) as unknown as BadgeRow[]) {
    rows.set(rowKey(b.set_id, b.value), b);
    refHeight.set(b.set_id, Math.max(refHeight.get(b.set_id) ?? 0, b.height));
  }
  return { sets, defaultSet, rows, refHeight, plateDisplay: new Map(sets.map((x) => [x.id, x.plate_display])) };
}

/** The set a member sees: their own choice when it still exists, otherwise the default. */
export function effectiveSet(g: BadgeGallery, chosen: string | null | undefined): string {
  return chosen && g.sets.some((s) => s.id === chosen) ? chosen : g.defaultSet;
}

/** The picture of a rank in a set; a set without one falls back to the default set's picture. */
export function badgeRow(g: BadgeGallery, set: string, rank: string): BadgeRow | null {
  return g.rows.get(rowKey(set, rank)) ?? g.rows.get(rowKey(g.defaultSet, rank)) ?? null;
}

export function badgeInfo(issuer: string, g: BadgeGallery, b: BadgeRow): BadgeInfo {
  return {
    badge_url: badgeUrl(issuer, b.set_id, b.value, b.version),
    badge: {
      set: b.set_id, width: b.width, height: b.height, art_top: b.art_top, art_bottom: b.art_bottom, art_left: b.art_left, art_right: b.art_right,
      plate_width: b.plate_width > 0 ? b.plate_width : b.art_right - b.art_left,
      plate_display: g.plateDisplay.get(b.set_id) ?? 48,
      ...fullOf(b),
      ref_height: g.refHeight.get(b.set_id) ?? b.height,
    },
  };
}

/** `{badge_url, badge}` of a rank for a member's set (both null when the rank has no badge). */
export function badgeFor(issuer: string, g: BadgeGallery, set: string, rank: string | null): BadgeInfo | { badge_url: null; badge: null } {
  const b = rank ? badgeRow(g, set, rank) : null;
  return b ? badgeInfo(issuer, g, b) : { badge_url: null, badge: null };
}

/** The badge of a rank in every set, in set order (`[{set, badge_url, badge}]`, both null where the set has no picture), for an App that shows the choices. */
export function badgesOfRank(issuer: string, g: BadgeGallery, rank: string): ({ set: string } & (BadgeInfo | { badge_url: null; badge: null }))[] {
  return g.sets.map((s) => {
    const b = g.rows.get(rowKey(s.id, rank));
    return { set: s.id, ...(b ? badgeInfo(issuer, g, b) : { badge_url: null, badge: null }) };
  });
}

// ---------- member's choice ----------

export async function memberBadgeSet(db: D1Database, memberId: string): Promise<string | null> {
  const r = await db.prepare("SELECT set_id FROM member_badge_sets WHERE member_id = ?").bind(memberId).first<{ set_id: string }>();
  return r?.set_id ?? null;
}

export interface Actor {
  memberId: string;
  requestId: string;
  now: Date;
  appId?: string | null;
}

/** Saves a member's choice; choosing the default set removes the row (no row = the default, which may change later). */
export async function setMemberBadgeSet(db: D1Database, memberId: string, set: string, isDefault: boolean, a: Actor): Promise<void> {
  const ts = taipeiIso(a.now);
  await db.batch([
    isDefault
      ? db.prepare("DELETE FROM member_badge_sets WHERE member_id = ?").bind(memberId)
      : db
          .prepare("INSERT INTO member_badge_sets (member_id, set_id, updated_at) VALUES (?, ?, ?) ON CONFLICT (member_id) DO UPDATE SET set_id = excluded.set_id, updated_at = excluded.updated_at")
          .bind(memberId, set, ts),
    auditStatement(db, { actorType: "member", actorId: memberId, action: "badge_set.choose", targetType: "member", targetId: memberId, result: "success", appId: a.appId ?? null, requestId: a.requestId, detail: { set } }, a.now),
  ]);
}

// ---------- pictures ----------

/** Checks an uploaded picture: a PNG of a sensible size. Reads the header only; the bytes are stored exactly as uploaded. */
export function checkBadgePng(bytes: Uint8Array): { ok: true; width: number; height: number } | { ok: false; message: string } {
  if (bytes.length > BADGE_MAX_BYTES) return { ok: false, message: "圖片太大（上限 4 MB）" };
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 33 || !sig.every((x, i) => bytes[i] === x)) return { ok: false, message: "請上傳 PNG 圖片" };
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(12) !== 0x49484452) return { ok: false, message: "請上傳 PNG 圖片" };
  const width = dv.getUint32(16);
  const height = dv.getUint32(20);
  if (!width || !height || width > BADGE_MAX_SIDE || height > BADGE_MAX_SIDE) return { ok: false, message: `圖片尺寸不正確（每邊 1～${BADGE_MAX_SIDE}），目前是 ${width}×${height}` };
  return { ok: true, width, height };
}

export function checkArtRange(top: unknown, bottom: unknown, height: number): { ok: true; top: number; bottom: number } | { ok: false } {
  if (!Number.isInteger(top) || !Number.isInteger(bottom)) return { ok: false };
  const t = top as number;
  const b = bottom as number;
  return t >= 0 && b > t && b <= height ? { ok: true, top: t, bottom: b } : { ok: false };
}

/** 左右緣（art_left／art_right）：沒給就是整張寬（舊的上傳方式）。 */
export function checkArtSides(left: unknown, right: unknown, width: number): { ok: true; left: number; right: number } | { ok: false } {
  if (left === undefined && right === undefined) return { ok: true, left: 0, right: width };
  if (!Number.isInteger(left) || !Number.isInteger(right)) return { ok: false };
  const l = left as number;
  const r = right as number;
  return l >= 0 && r > l && r <= width ? { ok: true, left: l, right: r } : { ok: false };
}

/** 真實寬度（沿著斜邊量的獎章本身寬度）：沒給或不合理（小於 1、超過本體寬的 1.5 倍）就用本體寬 art_right − art_left。 */
export function plateWidthOf(plate: unknown, sides: { left: number; right: number }): number {
  const w = sides.right - sides.left;
  return Number.isInteger(plate) && (plate as number) >= 1 && (plate as number) <= Math.ceil(w * 1.5) ? (plate as number) : w;
}

/** 含陰影的範圍：量過（四邊合理、包住本體、在圖內）就用量到的，否則和本體一樣。 */
function fullOf(b: BadgeRow): { full_left: number; full_top: number; full_right: number; full_bottom: number } {
  const ok = b.full_left >= 0 && b.full_top >= 0 && b.full_right <= b.width && b.full_bottom <= b.height && b.full_left <= b.art_left && b.full_top <= b.art_top && b.full_right >= b.art_right && b.full_bottom >= b.art_bottom;
  return ok ? { full_left: b.full_left, full_top: b.full_top, full_right: b.full_right, full_bottom: b.full_bottom } : { full_left: b.art_left, full_top: b.art_top, full_right: b.art_right, full_bottom: b.art_bottom };
}

/** 上傳時送來的含陰影範圍（full_left、full_top、full_right、full_bottom）：四個都給、包住本體、在圖內才收，否則等於本體。 */
export function checkFull(q: { full_left?: number; full_top?: number; full_right?: number; full_bottom?: number }, art: { top: number; bottom: number; left: number; right: number }, size: { width: number; height: number }): { left: number; top: number; right: number; bottom: number } {
  const v = [q.full_left, q.full_top, q.full_right, q.full_bottom];
  const ok = v.every((n) => Number.isInteger(n)) && q.full_left! >= 0 && q.full_top! >= 0 && q.full_right! <= size.width && q.full_bottom! <= size.height && q.full_left! <= art.left && q.full_top! <= art.top && q.full_right! >= art.right && q.full_bottom! >= art.bottom;
  return ok ? { left: q.full_left!, top: q.full_top!, right: q.full_right!, bottom: q.full_bottom! } : { left: art.left, top: art.top, right: art.right, bottom: art.bottom };
}

const audit = (db: D1Database, a: Actor, action: string, set: string, rank: string) =>
  auditStatement(db, { actorType: "staff", actorId: a.memberId, action, targetType: "rank_badge", targetId: `${set}/${rank}`, result: "success", requestId: a.requestId, detail: { set, rank } }, a.now);

/**
 * The R2 picture behind a public address. `set` null = the old address /badges/<code>.png (before badge sets): the default set.
 * A rank that shares another rank's picture (image_of, ADR 0044) shows that picture; a set without the rank shows the default set's.
 */
export async function badgeObject(db: D1Database, bucket: R2Bucket | undefined, set: string | null, code: string): Promise<R2ObjectBody | null> {
  if (!bucket) return null;
  const rank = currentRankCode(code); // an address saved before 0047 (/badges/r15b.png) still shows the picture
  const row = await db
    .prepare(
      `SELECT b.set_id AS set_id, COALESCE(b.image_of, b.value) AS pic FROM rank_badges b JOIN badge_sets s ON s.id = b.set_id
       WHERE b.value = ? AND (b.set_id = ? OR s.is_default = 1) ORDER BY (b.set_id = ?) DESC LIMIT 1`,
    )
    .bind(rank, set ?? "", set ?? "")
    .first<{ set_id: string; pic: string }>();
  if (!row || !isRankCode(row.pic)) return null;
  return bucket.get(badgeKey(row.set_id, row.pic));
}

/** The rank must be an existing 獎銜 option. */
export async function rankExists(db: D1Database, value: string): Promise<boolean> {
  const r = await db.prepare("SELECT 1 AS x FROM amway_options WHERE field_key = 'rank' AND value = ?").bind(value).first<{ x: number }>();
  return !!r;
}

export async function setExists(db: D1Database, set: string): Promise<boolean> {
  return !!(await db.prepare("SELECT 1 AS x FROM badge_sets WHERE id = ?").bind(set).first<{ x: number }>());
}

/** Stores a badge (new or replacement) exactly as uploaded. Returns false when R2 refused the file, so nothing points at a missing picture. */
export async function saveBadge(
  db: D1Database,
  bucket: R2Bucket,
  set: string,
  rank: string,
  bytes: Uint8Array,
  size: { width: number; height: number; artTop: number; artBottom: number; artLeft: number; artRight: number; plateWidth: number; full: { left: number; top: number; right: number; bottom: number } },
  a: Actor,
): Promise<boolean> {
  try {
    await bucket.put(badgeKey(set, rank), bytes, { httpMetadata: { contentType: "image/png" } });
  } catch {
    return false;
  }
  const ts = taipeiIso(a.now);
  const { width, height, artTop, artBottom, artLeft, artRight, plateWidth, full } = size;
  await db.batch([
    db
      .prepare(
        `INSERT INTO rank_badges (set_id, value, version, width, height, art_top, art_bottom, art_left, art_right, plate_width, full_left, full_top, full_right, full_bottom, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (set_id, value) DO UPDATE SET version = rank_badges.version + 1, width = excluded.width, height = excluded.height,
           art_top = excluded.art_top, art_bottom = excluded.art_bottom, art_left = excluded.art_left, art_right = excluded.art_right, plate_width = excluded.plate_width,
           full_left = excluded.full_left, full_top = excluded.full_top, full_right = excluded.full_right, full_bottom = excluded.full_bottom, updated_at = excluded.updated_at, image_of = NULL`,
      )
      .bind(set, rank, width, height, artTop, artBottom, artLeft, artRight, plateWidth, full.left, full.top, full.right, full.bottom, ts),
    // Ranks of the same set that show this rank's picture follow it: a new version (new address), the new size and artwork range.
    db.prepare("UPDATE rank_badges SET version = version + 1, width = ?, height = ?, art_top = ?, art_bottom = ?, art_left = ?, art_right = ?, plate_width = ?, full_left = ?, full_top = ?, full_right = ?, full_bottom = ?, updated_at = ? WHERE set_id = ? AND image_of = ?")
      .bind(width, height, artTop, artBottom, artLeft, artRight, plateWidth, full.left, full.top, full.right, full.bottom, ts, set, rank),
    audit(db, a, "rank_badge.save", set, rank),
  ]);
  return true;
}

/** Removes a badge from a set: that set falls back to the default set's picture for the rank (or none). */
export async function removeBadge(db: D1Database, bucket: R2Bucket | undefined, set: string, rank: string, a: Actor): Promise<boolean> {
  const r = await db.prepare("DELETE FROM rank_badges WHERE set_id = ? AND value = ?").bind(set, rank).run();
  if (!r.meta.changes) return false;
  // Ranks of the set that showed this rank's picture have nothing left to show.
  await db.batch([db.prepare("DELETE FROM rank_badges WHERE set_id = ? AND image_of = ?").bind(set, rank), audit(db, a, "rank_badge.remove", set, rank)]);
  await dropFiles(bucket, [badgeKey(set, rank)]);
  return true;
}
