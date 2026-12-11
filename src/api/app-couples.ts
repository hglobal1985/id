// 夫妻名單（杜杜龍 2026-12-11，ADR 0054）：
//   · 管理：/v1/eligibility/assist/couples（列出、新增、修改、解除），只限超級管理員，用他在 App 內登入的會員 Token。
//   · 讀取：GET /v1/couples/resolve?name=，App 的服務 Token，把自己存的單人名字換成夫妻的 display。
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { missingScope } from "./auth";
import { grantsOfMember, rolesOf } from "../db/staff";
import { can } from "../admin/roles";
import { suggestPeople } from "../db/couple-people";
import { viewCouple, viewCouples } from "../db/couple-view";
import { getMember } from "../db/identity";
import { auditStatement } from "../db/audit";
import { resolveIssuer } from "../oidc/config";
import { checkServiceToken } from "../db/service";
import { allowed } from "../lib/ratelimit";
import { unbindSpouse, type BindingRow } from "../db/spouse";
import { kickDelivery, notifyProfileChanged } from "../webhooks/notify";
import { normTerm } from "../vocab/terms";
import { taipeiIso } from "../lib/time";
import { listOptions, rankOrder, staffAdjust } from "../db/amway";
import { getPerson } from "../db/people";
import {
  COUPLE_LIST_MAX,
  DISPLAY_MAX,
  NAME_MAX,
  backfillCouples,
  cleanName,
  createCouple,
  deleteCoupleStatements,
  displayOf,
  getCouple,
  linkCouplePeople,
  listCouples,
  memberName,
  resolveCouple,
  rewriteForCouple,
  updateCouple,
  type Actor,
  type Conflict,
  type CoupleRow,
  type RankMode,
} from "../db/couples";

type C = Context<AppBindings>;
const security = [{ bearer: [] }];
const PersonSchema = z.object({ name: z.string().max(200).optional(), member_id: z.string().max(64).nullable().optional(), person_id: z.string().max(64).optional().openapi({ description: "Link this person (not registered) to the non-member people registry (人名簿, ADR 0058): a person_id from GET /v1/people or the name suggestions. The name defaults to that person's display_name; their rank is the registry's." }), short: z.string().max(200).nullable().optional().openapi({ description: "This person's name in the couple's display (顯示名稱, 杜杜龍 2026-12-11); null or empty = the name. display = the two shown names joined by &." }), rank: z.string().max(60).nullable().optional().openapi({ description: "Only with rank_mode separate (各自維持獎銜, ADR 0057; with shared → 422 reason shared_mode, use award): this person's rank code (field-definitions rank.options), null = none. For a registered member it changes that member's own rank right away (only theirs; their Apps get member.profile_changed), as a 超級管理員 adjustment (杜杜龍 2026-12-11)." }) }).strict();
const RankModeSchema = z.enum(["shared", "separate"]).openapi({ description: "共用獎銜 (shared: both always have the same rank, set with award) or 各自維持 (separate: each keeps their own rank and label shows it in brackets after the name). Ask it every time a couple is bound (杜杜龍 2026-12-11, ADR 0057); default shared." });
const PersonOutSchema = z.object({ name: z.string(), member_id: z.string().nullable(), short: z.string().nullable(), person_id: z.string().nullable().openapi({ description: "Not registered but in the people registry (人名簿): that person_id" }), rank: z.string().nullable().openapi({ description: "shared: the couple's rank; separate: this person's own (a member's reviewed rank, or the rank kept for someone not registered)" }), rank_label: z.string().nullable(), rank_label_short: z.string().nullable().openapi({ description: "rank_label shortened for display (GAR / EDC / F.)" }) });
const CoupleSchema = z
  .object({
    couple_id: z.string(),
    rank: z.string().nullable().openapi({ description: "The couple's rank code (ADR 0055): both registered spouses always have it; kept here for a spouse not registered yet." }),
    a: PersonOutSchema,
    b: PersonOutSchema,
    rank_mode: z.enum(["shared", "separate"]),
    rank_label: z.string().nullable().openapi({ description: "shared: the couple's rank label; separate: null (see a.rank_label / b.rank_label)" }),
    rank_label_short: z.string().nullable().openapi({ description: "rank_label shortened for display (GAR / EDC / F.)" }),
    label: z.string().openapi({ description: "What to show for the couple (ADR 0057): shared = display; separate = each shown name with the rank in brackets, 「曾采婕（執行專才鑽石）&陳泰榮（翡翠）」. Never stored in upline fields (those keep display)." }),
    first: z.enum(["a", "b"]),
    short_name: z.string().nullable(),
    display: z.string(),
    source: z.enum(["member_number", "manual"]),
    updated_at: z.string(),
  })
  .openapi("Couple");
const IdParam = z.object({ couple_id: z.string().max(64) });
const PersonSuggestionSchema = z
  .object({
    name: z.string(),
    member_id: z.string().nullable(),
    person_id: z.string().nullable().openapi({ description: "In the non-member people registry (人名簿): send it as person_id" }),
    kind: z.enum(["member", "guest"]),
    source: z.string().openapi({ description: "central, or the app_id of the App that keeps this name" }),
    source_label: z.string(),
    rank_label: z.string().nullable(),
    rank_label_short: z.string().nullable(),
    center: z.string().nullable(),
    avatar_url: z.string().nullable(),
    note: z.string().nullable(),
    couple: z.object({ couple_id: z.string(), display: z.string() }).nullable(),
  })
  .openapi("CouplePersonSuggestion");
const RULES =
  " `display` = the first person's shown name (`short`, else `name`), `&`, the other's (`王小明&李小美`, no spaces), at most 50 characters (longer → 422 field short_name, reason display_too_long: give shorter shown names). Each person's `short` can be changed on its own (杜杜龍 2026-12-11); `short_name` (one text for the whole couple) is kept for older Apps only and wins when set. Names are matched ignoring surrounding spaces, full/half width and letter case. One person (the same member_id, or the same name) is in at most one couple: 409 already_in_couple (`details.who` a / b, `details.couple_id`); a display another couple shows → 409 duplicate_display. Audited.";

/** The same couple routes for an App (the 超級管理員's member token) and for central's back office (session, couples.manage). */
function coupleRoutes(base: string, sec: { [k: string]: string[] }[], who: string) {
  const listRoute = createRoute({
  method: "get",
  path: base,
  tags: ["couples"],
  summary: `The couple list (${who}).`,
  description: "`q` matches both names and the short name. Ordered by display; `limit` 1–100 (default 50); `cursor` = the previous `next_cursor` (null = last page). Returns `{items: [{couple_id, a: {name, member_id}, b: {name, member_id}, first, short_name, display, source, updated_at}], next_cursor}`. `source` is member_number (two members sharing a member number bound themselves; added automatically) or manual.",
  security: sec,
  request: { query: z.object({ q: z.string().max(60).optional(), limit: z.coerce.number().int().min(1).max(COUPLE_LIST_MAX).optional(), cursor: z.string().max(300).optional() }) },
  responses: { 200: { description: "Couples", content: json(z.object({ items: z.array(CoupleSchema), next_cursor: z.string().nullable() })) }, 401: err("unauthenticated"), 403: err("forbidden"), 422: err("invalid_field") },
});
  const createRoute_ = createRoute({
  method: "post",
  path: base,
  tags: ["couples"],
  summary: `Add a couple (${who}).`,
  description:
    "Body `{a: {name, member_id?, short?, rank?}, b: {…}, first?: \"a\"|\"b\" (default a), rank_mode?: \"shared\"|\"separate\" (ask: 共用獎銜 or 各自維持; default shared), award?}`. With a member_id the name defaults to that member's display name; someone not registered has only a name. Right after, saved 上手白金 and 上手鑽石 values equal to either name become the couple's display (會後會小組 is left alone), and the members' Apps get member.profile_changed." +
    RULES,
  security: sec,
  request: { body: { required: true, content: json(z.object({ a: PersonSchema, b: PersonSchema, first: z.enum(["a", "b"]).optional(), short_name: z.string().max(200).nullable().optional(), award: z.string().max(60).optional().openapi({ description: "The couple's shared rank (共同獎銜, 杜杜龍 2026-12-11): a rank code of field-definitions rank.options, or \"higher\" (the higher of the two). Optional at any time (sets the rank of both registered spouses and of the couple record); needed after 409 award_mismatch. Ignored with rank_mode separate." }), rank_mode: RankModeSchema.optional() }).strict()) } },
  responses: { 201: { description: "Added", content: json(CoupleSchema) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found (member)"), 409: err("already_in_couple / duplicate_display"), 422: err("invalid_field") },
});
  const patchRoute = createRoute({
  method: "patch",
  path: `${base}/{couple_id}`,
  tags: ["couples"],
  summary: `Change a couple: order, short name, names, link a member (${who}).`,
  description:
    "Body (any of) `{first, a: {name?, short?, rank?}, b: {name?, short?, rank?}, rank_mode?, award?}`. rank_mode separate → shared: both get one rank (409 award_mismatch when they differ: send award); shared → separate: each keeps the rank they have now. (`short` null = back to the name; a registered member's name is theirs, but their `short` can be set here). When the display changes, every saved 上手白金, 上手鑽石 and 會後會小組白金領導人 value equal to the old display becomes the new one (single names are left alone), and the old display still converts when typed later." +
    RULES,
  security: sec,
  request: { params: IdParam, body: { required: true, content: json(z.object({ first: z.enum(["a", "b"]).optional(), short_name: z.string().max(200).nullable().optional(), a: z.object({ name: z.string().max(200).optional(), member_id: z.string().max(64).optional(), person_id: z.string().max(64).optional().openapi({ description: "Link this person (not registered) to the non-member people registry (人名簿, ADR 0058): a person_id from GET /v1/people or the name suggestions. The name defaults to that person's display_name; their rank is the registry's." }), short: z.string().max(200).nullable().optional().openapi({ description: "This person's name in the couple's display (顯示名稱, 杜杜龍 2026-12-11); null or empty = the name. display = the two shown names joined by &." }), rank: z.string().max(60).nullable().optional().openapi({ description: "Only with rank_mode separate (各自維持獎銜, ADR 0057; with shared → 422 reason shared_mode, use award): this person's rank code (field-definitions rank.options), null = none. For a registered member it changes that member's own rank right away (only theirs; their Apps get member.profile_changed), as a 超級管理員 adjustment (杜杜龍 2026-12-11)." }) }).strict().optional(), b: z.object({ name: z.string().max(200).optional(), member_id: z.string().max(64).optional(), person_id: z.string().max(64).optional().openapi({ description: "Link this person (not registered) to the non-member people registry (人名簿, ADR 0058): a person_id from GET /v1/people or the name suggestions. The name defaults to that person's display_name; their rank is the registry's." }), short: z.string().max(200).nullable().optional().openapi({ description: "This person's name in the couple's display (顯示名稱, 杜杜龍 2026-12-11); null or empty = the name. display = the two shown names joined by &." }), rank: z.string().max(60).nullable().optional().openapi({ description: "Only with rank_mode separate (各自維持獎銜, ADR 0057; with shared → 422 reason shared_mode, use award): this person's rank code (field-definitions rank.options), null = none. For a registered member it changes that member's own rank right away (only theirs; their Apps get member.profile_changed), as a 超級管理員 adjustment (杜杜龍 2026-12-11)." }) }).strict().optional(), award: z.string().max(60).optional().openapi({ description: "The couple's shared rank (共同獎銜, 杜杜龍 2026-12-11): a rank code of field-definitions rank.options, or \"higher\" (the higher of the two). Optional at any time (sets the rank of both registered spouses and of the couple record); needed after 409 award_mismatch. Ignored with rank_mode separate." }), rank_mode: RankModeSchema.optional() }).strict()) } },
  responses: { 200: { description: "Saved", content: json(CoupleSchema) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found"), 409: err("already_in_couple / duplicate_display"), 422: err("invalid_field") },
});
  const deleteRoute = createRoute({
  method: "delete",
  path: `${base}/{couple_id}`,
  tags: ["couples"],
  summary: `Remove a couple from the list (${who}). Saved values stay as they are; later input is no longer converted.`,
  description: "For source member_number this is the spouse unbinding itself (the same as DELETE /v1/me/spouse: the member who started the binding gets a new random member number, both spouses get a notice). Audited.",
  security: sec,
  request: { params: IdParam },
  responses: { 200: { description: "Removed", content: json(z.object({ deleted: z.literal(true), unbound: z.boolean() })) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found") },
});
  const peopleRoute = createRoute({
    method: "get",
    path: `${base}/people`,
    tags: ["couples"],
    summary: `Name suggestions for the two name fields when binding a couple (${who}, ADR 0056).`,
    description:
      "`q` = what was typed (empty: the newest members). Returns `{items: [{name, member_id, kind, source, source_label, rank_label, center, avatar_url, note, couple}]}`: registered members first (kind member, member_id set: send it as `member_id` so the couple is linked to the account), then people not registered (kind guest, only a name): those on the couple list (source central) and those each App keeps itself (source = that App's app_id, e.g. 行動大學's unregistered speakers), which central asks the App for right now over its people URL (platform settings) and never stores. `couple` set = already in a couple (show 「已和○○綁定」; binding them again gives 409 already_in_couple). At most 10 per source; an App that does not answer within 2.5 s is left out. 120 calls a minute per caller (429).",
    security: sec,
    request: { query: z.object({ q: z.string().max(60).optional() }) },
    responses: { 200: { description: "Suggestions", content: json(z.object({ items: z.array(PersonSuggestionSchema) })) }, 401: err("unauthenticated"), 403: err("forbidden"), 429: err("rate_limited") },
  });
  return { listRoute, createRoute_, patchRoute, deleteRoute, peopleRoute };
}
const APP_ROUTES = coupleRoutes("/v1/eligibility/assist/couples", [{ bearer: [] }], "超級管理員 only, their member token in an App");
const OFFICE_ROUTES = coupleRoutes("/v1/admin/couples", [{ session: [] }], "central back office, permission couples.manage");
const resolveRoute = createRoute({
  method: "get",
  path: "/v1/couples/resolve",
  tags: ["couples"],
  summary: "The couple's display for a name (this App's service token): to turn single names an App stored itself into the couple's display.",
  description: "`name` is a person's name or a display (current or earlier), matched ignoring surrounding spaces, full/half width and letter case. Returns `{display}`, or 404 when the name is in no couple. 120 calls a minute per App (429).",
  security,
  request: { query: z.object({ name: z.string().min(1).max(200) }) },
  responses: { 200: { description: "Display", content: json(z.object({ display: z.string(), label: z.string().openapi({ description: "What to show (ADR 0057): the display, or with 各自維持獎銜 each name followed by （獎銜）. Store display, show label." }), rank_mode: z.enum(["shared", "separate"]) })) }, 401: err("unauthenticated"), 404: err("not_found"), 429: err("rate_limited") },
});

type W = { actor: Actor & { actorId: string }; db: D1Database; rid: string };
type Gate = (c: C, action: string) => Promise<{ res: Response } | W>;

/** The handlers of one route set; `gate` decides who may use it (App member token, or central's back office). */
function registerCoupleSet(app: OpenAPIHono<AppBindings>, deps: Deps, R: ReturnType<typeof coupleRoutes>, gate: Gate) {
  const bad = (c: C, field: string, reason: string, message: string) => c.json(errorBody("invalid_field", message, c.get("requestId"), { field_key: field, reason }), 422);
  const conflict = (c: C, x: Conflict) =>
    x.who === "display"
      ? c.json(errorBody("duplicate_display", "另一對夫妻已經用這個顯示文字", c.get("requestId"), { couple_id: x.couple_id }), 409)
      : c.json(errorBody("already_in_couple", `${x.who === "a" ? "第一位" : "第二位"}已經在另一對夫妻裡`, c.get("requestId"), { who: x.who, couple_id: x.couple_id }), 409);
  const nameOk = (n: string) => n.length > 0 && [...n].length <= NAME_MAX;
  const shortOf = (raw: string | null | undefined) => (raw == null ? null : cleanName(raw) || null);
  /** 人名簿上的人（還沒綁定會員）；找不到或已綁定會員回 422。 */
  async function personOf(c: C, db: D1Database, who: "a" | "b", id: string | undefined): Promise<{ p: { id: string; name: string } | null } | { res: Response }> {
    if (!id) return { p: null };
    const g = await getPerson(db, id);
    if (!g) return { res: bad(c, `${who}.person_id`, "not_found", "人名簿上找不到這個人") };
    if (g.merged_into) return { res: bad(c, `${who}.person_id`, "merged", "這個人已經註冊成會員，請改用 member_id") };
    return { p: { id: g.id, name: g.display_name } };
  }
  /** 各自維持時改到的獎銜，也寫回人名簿上那個人（ADR 0058）。 */
  async function setPersonRank(db: D1Database, personId: string | null, v: string | null | undefined, now: Date) {
    if (!personId || v === undefined) return;
    await db.prepare("UPDATE people SET rank = ?, updated_at = ? WHERE id = ? AND merged_into IS NULL").bind(v, taipeiIso(now), personId).run();
  }
  /**
   * 各自維持獎銜（ADR 0057）時，這一位的獎銜：undefined＝不改；還沒註冊的記在名單上；已註冊的直接改他本人的獎銜（杜杜龍 2026-12-11：後台可分別設定兩人）。共用獎銜時用 award。
   * Returns the code to keep (null = none) or a 422.
   */
  async function sideRank(c: C, db: D1Database, who: "a" | "b", raw: string | null | undefined, mode: RankMode): Promise<{ v: string | null | undefined } | { res: Response }> {
    if (raw === undefined) return { v: undefined };
    if (mode === "shared") return { res: bad(c, `${who}.rank`, "shared_mode", "共用獎銜時請用「共同獎銜」設定") };
    if (raw === null || raw === "") return { v: null };
    const options = (await listOptions(db)).get("rank") ?? [];
    if (!options.some((o) => o.value === raw)) return { res: bad(c, `${who}.rank`, "not_an_option", "請從獎銜選項中選擇") };
    return { v: raw };
  }
  /** 各自維持時，後台幫已註冊的人改他自己的獎銜（只改他一個人；值一樣就不動），他的 App 收到 member.profile_changed。 */
  async function setOwnRank(c: C, w: W, memberId: string | null, v: string | null | undefined, now: Date) {
    if (!memberId || v === undefined) return;
    const cur = await w.db.prepare("SELECT value FROM amway_field_values WHERE member_id = ? AND field_key = 'rank'").bind(memberId).first<{ value: string | null }>();
    if ((cur?.value ?? null) === (v === null ? null : JSON.stringify(v))) return;
    await staffAdjust(w.db, memberId, "rank", v, w.actor.actorId, { appId: w.actor.appId, requestId: w.rid, now });
    await notifyProfileChanged(c, deps, memberId, ["rank"]);
  }
  /** Saves the rank mode and the ranks kept for people not registered; a couple from a spouse binding keeps the binding in step. */
  async function saveRankMode(w: W, row: Pick<CoupleRow, "id" | "binding_id" | "rank_mode">, mode: RankMode, aRank: string | null, bRank: string | null, now: Date) {
    const stmts = [w.db.prepare("UPDATE couples SET rank_mode = ?, a_rank = ?, b_rank = ?" + (mode === "separate" ? ", rank = NULL" : "") + " WHERE id = ?").bind(mode, aRank, bRank, row.id)];
    if (row.binding_id) stmts.push(w.db.prepare("UPDATE spouse_bindings SET rank_mode = ? WHERE id = ?").bind(mode, row.binding_id));
    if (row.rank_mode !== mode) stmts.push(auditStatement(w.db, { actorType: "staff", actorId: w.actor.actorId, action: "couple.rank_mode", targetType: "couple", targetId: row.id, result: "success", appId: w.actor.appId, requestId: w.rid, detail: { from: row.rank_mode, to: mode } }, now));
    await w.db.batch(stmts);
  }
  async function notifyChanged(c: C, changed: Map<string, string[]>) {
    for (const [m, fields] of changed) await notifyProfileChanged(c, deps, m, fields);
  }

  /**
   * 夫妻獎銜同步（ADR 0055）：兩人（與這對夫妻記著的獎銜）不一樣時先回 409 award_mismatch，details 附各自的獎銜；
   * 超級管理員選好後帶 award（獎銜代碼，或 "higher"＝較高的那個）重送。
   */
  async function planRank(db: D1Database, ids: (string | null)[], coupleRank: string | null, award: string | undefined, extras: (string | null)[] = []): Promise<{ rank: string | null | undefined } | { res: (c: C) => Response }> {
    const members = ids.filter((x): x is string => !!x);
    const ranks = new Map<string, string | null>();
    for (const m of members) {
      const r = await db.prepare("SELECT value FROM amway_field_values WHERE member_id = ? AND field_key = 'rank'").bind(m).first<{ value: string | null }>();
      let v: unknown;
      try { v = r?.value ? JSON.parse(r.value) : null; } catch { v = null; }
      ranks.set(m, typeof v === "string" ? v : null);
    }
    const values = [...new Set([...ranks.values(), coupleRank, ...extras].filter((x): x is string => !!x))];
    const options = (await listOptions(db)).get("rank") ?? [];
    const label = (v: string | null) => (v ? (options.find((o) => o.value === v)?.label ?? v) : null);
    if (award !== undefined) {
      if (award === "higher") {
        const order = await rankOrder(db);
        return { rank: values.sort((x, y) => (order.get(y) ?? -1) - (order.get(x) ?? -1))[0] ?? null };
      }
      if (!options.some((o) => o.value === award)) return { res: (c) => bad(c, "award", "not_an_option", "請從獎銜選項中選擇") };
      return { rank: award };
    }
    if (values.length <= 1) return { rank: values[0] };
    return {
      res: (c) =>
        c.json(
          errorBody("award_mismatch", "兩人的獎銜不一樣，請選擇夫妻要共用的獎銜", c.get("requestId"), {
            members: members.map((m) => ({ member_id: m, rank: ranks.get(m) ?? null, rank_label: label(ranks.get(m) ?? null) })),
            couple_rank: coupleRank,
            couple_rank_label: label(coupleRank),
          }),
          409,
        ),
    };
  }
  /** Gives both registered spouses (and the couple record) the decided rank; members already holding it are left alone. */
  async function applyRank(w: { c: C; db: D1Database; actor: Actor & { actorId: string } }, coupleId: string, ids: (string | null)[], rank: string | null | undefined, now: Date) {
    if (rank === undefined) return; // nobody has a rank yet
    const members = ids.filter((x): x is string => !!x);
    const ctx = { appId: w.actor.appId, requestId: w.actor.requestId, now };
    let target: string | null = null;
    for (const m of members) {
      const r = await w.db.prepare("SELECT value FROM amway_field_values WHERE member_id = ? AND field_key = 'rank'").bind(m).first<{ value: string | null }>();
      if ((r?.value ?? null) !== (rank === null ? null : JSON.stringify(rank))) target = m;
    }
    // One write reaches every holder (the couple is on the list now), with the 「已與配偶同步」 notice for the other one.
    if (target && (await staffAdjust(w.db, target, "rank", rank, w.actor.actorId, ctx)).length > 1) kickDelivery(w.c, deps);
    await w.db.prepare("UPDATE couples SET rank = ? WHERE id = ?").bind(rank, coupleId).run();
    // 連到非會員人名簿的那一位，人名簿上的獎銜也一起改（ADR 0058）。
    await w.db.prepare("UPDATE people SET rank = ?2, updated_at = ?3 WHERE merged_into IS NULL AND id IN (SELECT a_person_id FROM couples WHERE id = ?1 AND a_member_id IS NULL UNION SELECT b_person_id FROM couples WHERE id = ?1 AND b_member_id IS NULL)").bind(coupleId, rank, taipeiIso(now)).run();
  }

  app.openapi(R.listRoute, async (c) => {
    const w = await gate(c, "couple.list");
    if ("res" in w) return w.res as never;
    await backfillCouples(w.db, deps.now(), 50);
    const q = c.req.valid("query");
    const r = await listCouples(w.db, q.q ?? "", q.limit ?? 50, q.cursor ?? null);
    if (!r) return bad(c, "cursor", "format", "cursor 不正確") as never;
    return c.json({ items: await viewCouples(w.db, r.items), next_cursor: r.next_cursor }, 200);
  });

  app.openapi(
    R.createRoute_,
    async (c) => {
      const w = await gate(c, "couple.create");
      if ("res" in w) return w.res as never;
      const now = deps.now();
      const b = c.req.valid("json");
      const people: { name: string; member_id: string | null; person_id: string | null }[] = [];
      for (const [who, p] of [["a", b.a], ["b", b.b]] as const) {
        let name = p.name != null ? cleanName(p.name) : "";
        const mid = p.member_id ?? null;
        if (mid && p.person_id) return bad(c, `${who}.person_id`, "both", "會員和人名簿只能選一個") as never;
        const pr = await personOf(c, w.db, who, p.person_id);
        if ("res" in pr) return pr.res as never;
        if (pr.p && !name) name = pr.p.name;
        if (mid) {
          const n = await memberName(w.db, mid);
          if (n === null) return c.json(errorBody("not_found", `找不到${who === "a" ? "第一位" : "第二位"}會員`, w.rid, { who }), 404) as never;
          if (!name) name = n;
        }
        if (!nameOk(name)) return bad(c, `${who}.name`, name ? "too_long" : "required", name ? `名字最多 ${NAME_MAX} 字` : "請填寫名字") as never;
        people.push({ name, member_id: mid, person_id: pr.p?.id ?? null });
      }
      const [pa, pb] = people as [(typeof people)[number], (typeof people)[number]];
      if (pa.person_id && pa.person_id === pb.person_id) return bad(c, "b", "same_person", "兩位不能是同一個人") as never;
      if (normTerm(pa.name) === normTerm(pb.name) || (pa.member_id && pa.member_id === pb.member_id)) return bad(c, "b", "same_person", "兩位不能是同一個人") as never;
      for (const who of ["a", "b"] as const) {
        const v = shortOf(b[who].short);
        if (v && [...v].length > NAME_MAX) return bad(c, `${who}.short`, "too_long", `顯示名稱最多 ${NAME_MAX} 字`) as never;
      }
      const shape = { a_name: pa.name, a_member_id: pa.member_id, b_name: pb.name, b_member_id: pb.member_id, first: b.first ?? ("a" as const), short_name: shortOf(b.short_name), a_short: shortOf(b.a.short), b_short: shortOf(b.b.short) };
      if (shape.short_name && [...shape.short_name].length > DISPLAY_MAX) return bad(c, "short_name", "too_long", `簡稱最多 ${DISPLAY_MAX} 字`) as never;
      if ([...displayOf(shape)].length > DISPLAY_MAX) return bad(c, "short_name", "display_too_long", `兩人的顯示名稱合起來超過 ${DISPLAY_MAX} 字，請改短一點`) as never;
      const mode: RankMode = b.rank_mode ?? "shared";
      const ra = await sideRank(c, w.db, "a", b.a.rank, mode);
      if ("res" in ra) return ra.res as never;
      const rb = await sideRank(c, w.db, "b", b.b.rank, mode);
      if ("res" in rb) return rb.res as never;
      const plan = mode === "shared" ? await planRank(w.db, [shape.a_member_id, shape.b_member_id], null, b.award) : null;
      if (plan && "res" in plan) return plan.res(c) as never;
      const r = await createCouple(w.db, { ...shape, source: "manual", binding_id: null }, w.actor, now);
      if (!r.ok) return conflict(c, r.conflict) as never;
      if (pa.person_id || pb.person_id) await w.db.prepare("UPDATE couples SET a_person_id = ?, b_person_id = ? WHERE id = ?").bind(pa.person_id, pb.person_id, r.couple.id).run();
      await linkCouplePeople(w.db, [r.couple.id]);
      if (mode === "separate") {
        await saveRankMode(w, { id: r.couple.id, binding_id: null, rank_mode: "shared" }, mode, shape.a_member_id ? null : (ra.v ?? null), shape.b_member_id ? null : (rb.v ?? null), now);
        await setOwnRank(c, w, shape.a_member_id, ra.v, now);
        await setOwnRank(c, w, shape.b_member_id, rb.v, now);
        const linked = (await getCouple(w.db, r.couple.id))!;
        await setPersonRank(w.db, linked.a_person_id, ra.v, now);
        await setPersonRank(w.db, linked.b_person_id, rb.v, now);
      }
      if (plan) await applyRank({ ...w, c }, r.couple.id, [shape.a_member_id, shape.b_member_id], plan.rank, now);
      await notifyChanged(c, await rewriteForCouple(w.db, r.couple.id, w.actor, now, { names: true }));
      return c.json(await viewCouple(w.db, (await getCouple(w.db, r.couple.id))!), 201);
    },
    (result, c) => (result.success ? undefined : (c.json(errorBody("invalid_field", "請求內容不正確", c.get("requestId"), { reason: "format" }), 422) as never)),
  );

  app.openapi(
    R.patchRoute,
    async (c) => {
      const w = await gate(c, "couple.update");
      if ("res" in w) return w.res as never;
      const now = deps.now();
      const row = await getCouple(w.db, c.req.valid("param").couple_id);
      if (!row) return c.json(errorBody("not_found", "找不到這對夫妻", w.rid), 404) as never;
      const b = c.req.valid("json");
      const next: Pick<CoupleRow, "a_name" | "a_member_id" | "b_name" | "b_member_id" | "first" | "short_name" | "a_short" | "b_short"> = {
        a_name: b.a?.name !== undefined ? cleanName(b.a.name) : row.a_name,
        a_member_id: row.a_member_id,
        b_name: b.b?.name !== undefined ? cleanName(b.b.name) : row.b_name,
        b_member_id: row.b_member_id,
        first: b.first ?? row.first,
        short_name: b.short_name === undefined ? row.short_name : shortOf(b.short_name),
        a_short: b.a?.short === undefined ? row.a_short : shortOf(b.a.short),
        b_short: b.b?.short === undefined ? row.b_short : shortOf(b.b.short),
      };
      // 配偶之後註冊：把 member_id 連上（只能連給還沒有帳號的那一位），名字沒給就用會員的顯示名稱；這對的獎銜會帶給他（ADR 0055）。
      for (const who of ["a", "b"] as const) {
        const mid = b[who]?.member_id;
        if (!mid) continue;
        const have = who === "a" ? row.a_member_id : row.b_member_id;
        if (have && have !== mid) return bad(c, `${who}.member_id`, "already_linked", "這一位已經連到會員帳號，不能更換") as never;
        const n = await memberName(w.db, mid);
        if (n === null) return c.json(errorBody("not_found", "找不到這位會員", w.rid, { who }), 404) as never;
        if (who === "a") { next.a_member_id = mid; if (b.a?.name === undefined) next.a_name = n; }
        else { next.b_member_id = mid; if (b.b?.name === undefined) next.b_name = n; }
      }
      if (next.a_member_id && next.a_member_id === next.b_member_id) return bad(c, "b", "same_person", "兩位不能是同一個人") as never;
      // 沒註冊的那一位連到人名簿（ADR 0058）：名字沒給就用人名簿的名字。
      const personIds = { a: row.a_person_id ?? null, b: row.b_person_id ?? null };
      for (const who of ["a", "b"] as const) {
        const pid = b[who]?.person_id;
        if (!pid) continue;
        if ((who === "a" ? next.a_member_id : next.b_member_id) || b[who]?.member_id) return bad(c, `${who}.person_id`, "member", "這一位已經連到會員帳號") as never;
        const pr = await personOf(c, w.db, who, pid);
        if ("res" in pr) return pr.res as never;
        personIds[who] = pr.p!.id;
        if (b[who]?.name === undefined) {
          if (who === "a") next.a_name = pr.p!.name;
          else next.b_name = pr.p!.name;
        }
      }
      if (personIds.a && personIds.a === personIds.b) return bad(c, "b", "same_person", "兩位不能是同一個人") as never;
      for (const who of ["a", "b"] as const) {
        const n = who === "a" ? next.a_name : next.b_name;
        if (!nameOk(n)) return bad(c, `${who}.name`, n ? "too_long" : "required", n ? `名字最多 ${NAME_MAX} 字` : "請填寫名字") as never;
      }
      if (normTerm(next.a_name) === normTerm(next.b_name)) return bad(c, "b", "same_person", "兩位不能是同一個人") as never;
      if (next.short_name && [...next.short_name].length > DISPLAY_MAX) return bad(c, "short_name", "too_long", `簡稱最多 ${DISPLAY_MAX} 字`) as never;
      for (const who of ["a", "b"] as const) {
        const v = who === "a" ? next.a_short : next.b_short;
        if (v && [...v].length > NAME_MAX) return bad(c, `${who}.short`, "too_long", `顯示名稱最多 ${NAME_MAX} 字`) as never;
      }
      if ([...displayOf(next)].length > DISPLAY_MAX) return bad(c, "short_name", "display_too_long", `兩人的顯示名稱合起來超過 ${DISPLAY_MAX} 字，請改短一點`) as never;
      const linking = next.a_member_id !== row.a_member_id || next.b_member_id !== row.b_member_id;
      const oldMode: RankMode = row.rank_mode === "separate" ? "separate" : "shared";
      const mode: RankMode = b.rank_mode ?? oldMode;
      // 各自維持：還沒註冊的人留著自己的獎銜（從共用改過來時先帶入原本的共同獎銜）；連上會員帳號就改用他自己的。
      const ra = await sideRank(c, w.db, "a", b.a?.rank, mode);
      if ("res" in ra) return ra.res as never;
      const rb = await sideRank(c, w.db, "b", b.b?.rank, mode);
      if ("res" in rb) return rb.res as never;
      const keep = (v: string | null | undefined, old: string | null, mid: string | null) => (mode === "shared" || mid ? null : v !== undefined ? v : oldMode === "shared" ? row.rank : old);
      const aRank = keep(ra.v, row.a_rank, next.a_member_id);
      const bRank = keep(rb.v, row.b_rank, next.b_member_id);
      const joining = mode === "shared" && oldMode === "separate";
      const plan =
        mode === "shared" && (linking || joining || b.award !== undefined)
          ? await planRank(w.db, [next.a_member_id, next.b_member_id], joining ? null : row.rank, b.award, joining ? [next.a_member_id ? null : row.a_rank, next.b_member_id ? null : row.b_rank] : [])
          : null;
      if (plan && "res" in plan) return plan.res(c) as never;
      const r = await updateCouple(w.db, row, next, w.actor, now);
      if (!r.ok) return conflict(c, r.conflict) as never;
      if (personIds.a !== (row.a_person_id ?? null) || personIds.b !== (row.b_person_id ?? null)) {
        await w.db.prepare("UPDATE couples SET a_person_id = ?, b_person_id = ? WHERE id = ?").bind(next.a_member_id ? null : personIds.a, next.b_member_id ? null : personIds.b, row.id).run();
      }
      await linkCouplePeople(w.db, [row.id]);
      if (mode !== oldMode || aRank !== (row.a_rank ?? null) || bRank !== (row.b_rank ?? null)) await saveRankMode(w, row, mode, aRank, bRank, now);
      if (mode === "separate") {
        await setPersonRank(w.db, next.a_member_id ? null : personIds.a, ra.v, now);
        await setPersonRank(w.db, next.b_member_id ? null : personIds.b, rb.v, now);
      }
      if (plan) await applyRank({ ...w, c }, row.id, [next.a_member_id, next.b_member_id], plan.rank, now);
      if (mode === "separate") {
        await setOwnRank(c, w, next.a_member_id, ra.v, now);
        await setOwnRank(c, w, next.b_member_id, rb.v, now);
      }
      if (r.couple.display !== row.display || next.a_name !== row.a_name || next.b_name !== row.b_name) {
        await notifyChanged(c, await rewriteForCouple(w.db, row.id, w.actor, now, { names: next.a_name !== row.a_name || next.b_name !== row.b_name }));
      }
      return c.json(await viewCouple(w.db, (await getCouple(w.db, row.id))!), 200);
    },
    (result, c) => (result.success ? undefined : (c.json(errorBody("invalid_field", "請求內容不正確", c.get("requestId"), { reason: "format" }), 422) as never)),
  );

  app.openapi(R.deleteRoute, async (c) => {
    const w = await gate(c, "couple.delete");
    if ("res" in w) return w.res as never;
    const now = deps.now();
    const row = await getCouple(w.db, c.req.valid("param").couple_id);
    if (!row) return c.json(errorBody("not_found", "找不到這對夫妻", w.rid), 404) as never;
    const binding = row.binding_id
      ? await w.db.prepare("SELECT id, initiator_id, partner_id, created_at FROM spouse_bindings WHERE id = ? AND ended_at IS NULL").bind(row.binding_id).first<BindingRow>()
      : null;
    if (binding) {
      // 相同會員編號綁定的夫妻：解除＝現有的解除夫妻綁定（同一套後續處理；名單上的這一筆一起刪除）。
      const starter = await getMember(w.db, binding.initiator_id);
      await unbindSpouse(w.db, { memberId: binding.initiator_id, binding, fallbackCountry: starter?.registration_country ?? "TW", appId: w.actor.appId, requestId: w.rid, now, staffId: w.actor.actorId });
    }
    await w.db.batch([
      ...deleteCoupleStatements(w.db, row.id),
      auditStatement(w.db, { actorType: "staff", actorId: w.actor.actorId, action: "couple.delete", targetType: "couple", targetId: row.id, result: "success", appId: w.actor.appId, requestId: w.rid, detail: { source: row.source, unbound: binding ? "yes" : "no" } }, now),
    ]);
    return c.json({ deleted: true as const, unbound: !!binding }, 200);
  });

  app.openapi(R.peopleRoute, async (c) => {
    const w = await gate(c, "couple.people");
    if ("res" in w) return w.res as never;
    if (!(await allowed(c.env.RL_READ, `couple-people:${w.actor.actorId}`))) {
      c.header("retry-after", "60");
      return c.json(errorBody("rate_limited", "Too many requests", w.rid, { retry_after: 60 }), 429) as never;
    }
    const items = await suggestPeople(w.db, c.env, c.req.valid("query").q ?? "", deps.now());
    return c.json({ items }, 200);
  });
}

/** App routes: the caller must hold 管理夫妻名單 (超級管理員 by default) and be signed in to an App; refusals are audited. */
export function registerCoupleRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  registerCoupleSet(app, deps, APP_ROUTES, async (c, action) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return { res: denied };
    const db = c.env.DB;
    const auth = c.get("auth");
    const rid = c.get("requestId");
    c.header("cache-control", "no-store");
    const refuse = async (reason: string, message: string) => {
      await auditStatement(db, { actorType: "member", actorId: auth.memberId, action, result: "denied", appId: auth.appId ?? null, requestId: rid, detail: { reason } }, deps.now()).run();
      return { res: c.json(errorBody("forbidden", message, rid), 403) };
    };
    if (!auth.appId) return refuse("not_an_app", "只有 App 內登入的會員可以使用");
    const me = await getMember(db, auth.memberId);
    if (!me || me.status !== "active") return refuse("inactive", "帳號不可用");
    const [roles, grants] = await Promise.all([rolesOf(db, auth.memberId), grantsOfMember(db, auth.memberId)]);
    if (!can(roles, "couples.manage", grants)) return refuse("no_permission", "只有超級管理員可以管理夫妻名單");
    return { actor: { actorType: "staff", actorId: auth.memberId, appId: auth.appId, requestId: rid }, db, rid };
  });

  app.openapi(resolveRoute, async (c) => {
    c.header("cache-control", "no-store");
    const rid = c.get("requestId");
    const appId = await checkServiceToken(c.env, deps, resolveIssuer(c.env, c.req.url), c.req.header("authorization"));
    if (!appId) {
      c.header("www-authenticate", 'Bearer realm="hglobal-id"');
      return c.json(errorBody("unauthenticated", "A valid service token is required", rid), 401) as never;
    }
    if (!(await allowed(c.env.RL_READ, `svc-couples:${appId}`))) {
      c.header("retry-after", "60");
      return c.json(errorBody("rate_limited", "Too many requests", rid, { retry_after: 60 }), 429) as never;
    }
    const display = await resolveCouple(c.env.DB, c.req.valid("query").name);
    if (!display) return c.json(errorBody("not_found", "這個名字不在夫妻名單裡", rid), 404) as never;
    const row = await c.env.DB.prepare("SELECT id FROM couples WHERE display = ? LIMIT 1").bind(display).first<{ id: string }>();
    const full = row ? await getCouple(c.env.DB, row.id) : null;
    const v = full ? await viewCouple(c.env.DB, full) : null;
    return c.json({ display, label: v?.label ?? display, rank_mode: v?.rank_mode ?? "shared" }, 200);
  });
}

/** Central's back office (夫妻名單 page): staff session with 管理夫妻名單. Register after the /v1/admin/* sign-in check. */
export function registerCoupleOfficeRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  registerCoupleSet(app, deps, OFFICE_ROUTES, async (c, action) => {
    const st = c.get("staff");
    const rid = c.get("requestId");
    if (!can(st.roles, "couples.manage", st.grants)) {
      await auditStatement(c.env.DB, { actorType: "staff", actorId: st.memberId, action, result: "denied", appId: null, requestId: rid, detail: { reason: "no_permission" } }, deps.now()).run();
      return { res: c.json(errorBody("forbidden", "Not permitted for your role", rid, { required_permission: "couples.manage" }), 403) };
    }
    return { actor: { actorType: "staff", actorId: st.memberId, appId: null, requestId: rid }, db: c.env.DB, rid };
  });
}
