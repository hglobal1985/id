// 非會員人名簿（杜杜龍 2026-12-11，ADR 0058）：還沒註冊會員的人全生態系共用一份，存在中央。
//   · App：/v1/people。寫入（新增、修改、刪除、綁定會員、匯入）＝有「管理非會員人名簿」權限（預設超級管理員）的人，用他在 App 內登入的會員 Token；
//     讀取（清單、讀一筆、lookup）也可以用任何一款已登記 App 的服務 Token（訪客也看得到課程上的上台者資訊）。
//   · 中央後台：/v1/admin/people（登入後台、有同一個權限）。兩邊用同一套處理程式。
// 每個寫入都有稽核（誰、哪個 App、哪一筆、欄位名稱；不記內容）；讀取不稽核。
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { resolveIssuer } from "../oidc/config";
import { checkAccessToken } from "../oidc/tokens";
import { checkServiceToken } from "../db/service";
import { getMember } from "../db/identity";
import { grantsOfMember, rolesOf } from "../db/staff";
import { can } from "../admin/roles";
import { auditStatement } from "../db/audit";
import { allowed } from "../lib/ratelimit";
import { recordTerms } from "../db/vocab";
import { staffAdjustStatements } from "../db/amway";
import { writeFieldStatements } from "../db/profile";
import { assistProfiles } from "../db/assist";
import { kickDelivery, notifyProfileChanged } from "../webhooks/notify";
import { taipeiIso } from "../lib/time";
import { coupleValue, forgetPersonStatements, linkCouplePeople, mergePersonInCouples, renamePersonInCouples, type Actor } from "../db/couples";
import {
  MERGE_FIELDS,
  PEOPLE_IMPORT_MAX,
  PEOPLE_LOOKUP_MAX,
  UPLINE_FIELDS,
  getPerson,
  insertPersonStatements,
  listPeople,
  lookupPeople,
  markMergedStatements,
  nameKey,
  nameTaken,
  personByName,
  rewriteNameMap,
  toPerson,
  updatePersonStatements,
  validatePerson,
  withRankInfo,
  type Invalid,
  type PersonValues,
} from "../db/people";
import { isTransient } from "../lib/transient";

type C = Context<AppBindings>;
const Any = z.record(z.string(), z.unknown());
const IdParam = z.object({ person_id: z.string().max(64) });
const Fields = z
  .object({
    display_name: z.string().max(200).optional(),
    aliases: z.union([z.array(z.string().max(200)).max(40), z.string().max(2000)]).nullable().optional(),
    legal_name: z.string().max(200).nullable().optional(),
    job_title: z.union([z.array(z.string().max(100)).max(20), z.string().max(1000)]).nullable().optional(),
    rank: z.string().max(60).nullable().optional(),
    education_system: z.string().max(200).nullable().optional(),
    education_center: z.string().max(200).nullable().optional(),
    upline_platinum: z.string().max(200).nullable().optional(),
    upline_diamond: z.string().max(200).nullable().optional(),
    after_meeting_group: z.string().max(200).nullable().optional(),
    join_date: z.string().max(20).nullable().optional(),
    non_amway: z.boolean().nullable().optional(),
  })
  .strict();
const FIELD_HELP =
  "Fields (all may be blank except display_name; the same values and checks as a member's basic data): `display_name` (正式名字, required, ≤50), `aliases` (其他寫法: other spellings of the same person, e.g. [\"史丹利\", \"Stanley\"]; a list, or one text split at 、 , or new lines; ≤20, each ≤50), `legal_name` (本名, ≤50), `job_title` (職稱, several allowed: a list, or one text split at 、 or ,; same rule as the member's 頭銜), `rank` (a rank code of GET /v1/amway/field-definitions rank.options), `education_system` (系統, ≤50), `education_center` (中心: a term of the central 地區教育中心 vocabulary, or 無), `upline_platinum`, `upline_diamond` (同上 allowed), `after_meeting_group` (無 / 不固定 allowed) (≤50; saved like a member's: a spouse's name becomes the couple's display, another spelling becomes the person's name), `join_date` (加入年份: a year like 2015, or YYYY-MM-DD; not in the future), `non_amway` (true = not an Amway member). null or an empty value clears a field. " +
  "A name and every other spelling belong to one person only in the whole registry (matched ignoring surrounding spaces, full/half width and letter case): one already used → 409 duplicate_name (details.person_id, details.name). ";
const PERSON_HELP =
  "A person is `{person_id, display_name, aliases, legal_name, job_title, rank, education_system, education_center, upline_platinum, upline_diamond, after_meeting_group, join_date, non_amway, merged_into, source_app, created_at, updated_at}` plus `rank_label`, `rank_label_short` (shortened for display: GAR / EDC / F.), `rank_label_en`, `rank_badge` (the same format as members/lookup, default badge set) and `badge_set`, and `hglobal` (2026-12-16, ADR 0066: true／false by the central rule; null for a person bound to a member). merged_into = the member it was bound to (then everything else is cleared).";

function peopleRoutes(base: string, sec: { [k: string]: string[] }[], who: string) {
  const listRoute = createRoute({
    method: "get",
    path: base,
    tags: ["people"],
    summary: `List or search the non-member people registry (${who}).`,
    description: "`q` matches display_name, legal_name and other spellings (contains). Ordered by name; `limit` 1–200 (default 50); `cursor` = the previous `next_cursor` (null = last page); `merged=1` also lists people already bound to a member. Returns `{people: [...], next_cursor}`. " + PERSON_HELP,
    security: sec,
    request: { query: z.object({ q: z.string().max(60).optional(), cursor: z.string().max(300).optional(), limit: z.coerce.number().int().min(1).max(200).optional(), merged: z.enum(["0", "1"]).optional() }) },
    responses: { 200: { description: "Page", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 429: err("rate_limited") },
  });
  const createRoute_ = createRoute({
    method: "post",
    path: base,
    tags: ["people"],
    summary: `Add a person to the non-member people registry (${who}).`,
    description: FIELD_HELP + "Right after, saved upline values (members' and the registry's) equal to one of the other spellings become the display_name, and couples whose unregistered person has this name are linked. " + PERSON_HELP + " Audited.",
    security: sec,
    request: { body: { required: true, content: json(Fields) } },
    responses: { 201: { description: "Created", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 409: err("duplicate_name"), 422: err("invalid_field") },
  });
  const lookupRoute = createRoute({
    method: "post",
    path: `${base}/lookup`,
    tags: ["people"],
    summary: `Read many people for display, by id or by name (${who}).`,
    description:
      "Body `{ids?: string[], display_names?: string[]}`, together at most 200. A name matches the display_name or any other spelling. Returns `{people: [...], matched_names: [{name, person_id}], not_found: {ids, display_names}}` (matched_names: which person each asked name belongs to, so the App can map its own stored names). 120 calls a minute per App (429). " +
      PERSON_HELP,
    security: sec,
    request: { body: { required: true, content: json(z.object({ ids: z.array(z.string().max(64)).max(PEOPLE_LOOKUP_MAX).optional(), display_names: z.array(z.string().max(200)).max(PEOPLE_LOOKUP_MAX).optional() }).strict()) } },
    responses: { 200: { description: "People", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 422: err("invalid_field"), 429: err("rate_limited") },
  });
  const importRoute = createRoute({
    method: "post",
    path: `${base}/import`,
    tags: ["people"],
    summary: `Import up to 500 people at once (moving an App's existing data, ${who}).`,
    description:
      FIELD_HELP +
      "Body `{items: [{display_name, ...}]}`. An item whose display_name (or one of its other spellings) is already a person updates that person (only the fields it sends; other spellings are added, not replaced) instead of adding one; a person already bound to a member is not changed (failed, reason already_merged). Each item is checked on its own: good ones are saved, bad ones are listed. Returns `{results: [{index, person_id, created}], failed: [{index, display_name, field_key, reason, message}], created, updated}`. Audited (counts only).",
    security: sec,
    request: { body: { required: true, content: json(z.object({ items: z.array(z.record(z.string(), z.unknown())).min(1).max(PEOPLE_IMPORT_MAX) }).strict()) } },
    responses: { 200: { description: "Imported", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 422: err("invalid_field") },
  });
  const getRoute_ = createRoute({
    method: "get",
    path: `${base}/{person_id}`,
    tags: ["people"],
    summary: `Read one person of the non-member people registry (${who}).`,
    description: PERSON_HELP,
    security: sec,
    request: { params: IdParam },
    responses: { 200: { description: "Person", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found") },
  });
  const putRoute = createRoute({
    method: "put",
    path: `${base}/{person_id}`,
    tags: ["people"],
    summary: `Change a person (only the fields sent, ${who}). Changing display_name renames the person.`,
    description:
      FIELD_HELP +
      "Renaming: the old name becomes one of the other spellings (remove it with aliases if unwanted), saved upline values equal to the old name become the new one, and the couples linked to this person are renamed too (their display and saved values follow). New other spellings: saved upline values equal to them become the display_name. A person already bound to a member cannot be changed (409 already_merged). Audited (field names only).",
    security: sec,
    request: { params: IdParam, body: { required: true, content: json(Fields) } },
    responses: { 200: { description: "Saved", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found"), 409: err("duplicate_name / already_merged"), 422: err("invalid_field") },
  });
  const deleteRoute = createRoute({
    method: "delete",
    path: `${base}/{person_id}`,
    tags: ["people"],
    summary: `Delete a person for good (${who}). Nothing of it is kept; couples keep only the name; saved upline values stay.`,
    security: sec,
    request: { params: IdParam },
    responses: { 200: { description: "Deleted", content: json(z.object({ deleted: z.literal(true) })) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found") },
  });
  const mergeRoute = createRoute({
    method: "post",
    path: `${base}/{person_id}/merge`,
    tags: ["people"],
    summary: `Bind a person to the member they became (${who}; cannot be undone).`,
    description:
      "Body `{member_id, take_from_person: [...]}`: the listed fields (legal_name, job_title, rank, education_system, education_center, upline_platinum, upline_diamond, after_meeting_group, join_date, non_amway) overwrite the member's own values with the person's; the others keep the member's values. " +
      "In one transaction the member's data is updated (as an approved change; the member is notified and their Apps get member.profile_changed) and the person is marked `merged_into = member_id`; afterwards it keeps only display_name and merged_into, everything else (other spellings too) is cleared. Couples linked to this person are linked to the member instead. " +
      "`join_date` that is only a year cannot be taken (a member's 加入日期 needs a full date): 422 reason year_only. `non_amway: true` turns the member's 「我是Amway會員」 off. Already bound → 409 already_merged; unknown or inactive member → 404. Returns `{person_id, member_id, taken, member}` (`member` = the member's basic data as GET /v1/eligibility/members/{member_id}/profile returns it). Audited.",
    security: sec,
    request: { params: IdParam, body: { required: true, content: json(z.object({ member_id: z.string().max(64), take_from_person: z.array(z.string().max(40)).max(20) }).strict()) } },
    responses: { 200: { description: "Bound", content: json(Any) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found"), 409: err("already_merged"), 422: err("invalid_field") },
  });
  return { listRoute, createRoute_, lookupRoute, importRoute, getRoute_, putRoute, deleteRoute, mergeRoute };
}
const APP_ROUTES = peopleRoutes("/v1/people", [{ bearer: [] }], "writes: 管理非會員人名簿 permission (超級管理員 by default) with their member token in an App; reads: also any App's service token");
const OFFICE_ROUTES = peopleRoutes("/v1/admin/people", [{ session: [] }], "central back office, permission people.manage");

/** Who may do this: kind service (an App's service token, reads only) or staff (a member with people.manage, in an App or in the back office). */
type Caller = { kind: "service"; appId: string } | { kind: "staff"; memberId: string; appId: string | null };
type Gate = (c: C, action: string, write: boolean) => Promise<Caller | Response>;

const invalid = (c: C, v: Invalid) => c.json(errorBody("invalid_field", v.message, c.get("requestId"), { field_key: v.field_key, reason: v.reason }), 422);
const badBody = (r: { success: boolean }, c: C) => {
  if (r.success) return;
  return c.json(errorBody("invalid_field", "請求內容不正確", c.get("requestId"), { reason: "format" }), 422) as never;
};
const dupName = (c: C, d: { name: string; person_id: string; display_name: string }) =>
  c.json(errorBody("duplicate_name", `「${d.name}」已經是人名簿上「${d.display_name}」的名字或其他寫法`, c.get("requestId"), { person_id: d.person_id, name: d.name }), 409);

/** 上手欄位照會員同一套規則存：配偶名字換成夫妻 display、其他寫法換成正式名字。 */
async function normalizeUplines(db: D1Database, v: PersonValues): Promise<void> {
  for (const f of UPLINE_FIELDS) {
    const cur = (v as Record<string, unknown>)[f];
    if (typeof cur === "string") (v as Record<string, unknown>)[f] = await coupleValue(db, f, cur);
  }
}

function registerPeopleSet(app: OpenAPIHono<AppBindings>, deps: Deps, R: ReturnType<typeof peopleRoutes>, gate: Gate) {
  const asStaff = (c: C, who: Caller) => (who.kind === "staff" ? null : c.json(errorBody("forbidden", "需要「管理非會員人名簿」權限", c.get("requestId")), 403));
  const audit = (c: C, who: Extract<Caller, { kind: "staff" }>, action: string, target: string, detail?: Record<string, string>) =>
    auditStatement(c.env.DB, { actorType: "staff", actorId: who.memberId, action, targetType: "person", targetId: target, result: "success", appId: who.appId, requestId: c.get("requestId"), ...(detail ? { detail } : {}) }, deps.now());
  const actorOf = (c: C, who: Extract<Caller, { kind: "staff" }>): Actor => ({ actorType: "staff", actorId: who.memberId, appId: who.appId, requestId: c.get("requestId") });
  const issuer = (c: C) => resolveIssuer(c.env, c.req.url);
  const one = async (c: C, id: string) => (await withRankInfo(c.env.DB, [(await getPerson(c.env.DB, id))!], issuer(c)))[0];
  async function notifyAll(c: C, changed: Map<string, string[]>) {
    for (const [m, fields] of changed) await notifyProfileChanged(c, deps, m, [...new Set(fields)]);
    if (changed.size) kickDelivery(c, deps);
  }

  app.openapi(R.listRoute, async (c) => {
    const who = await gate(c, "person.list", false);
    if (who instanceof Response) return who as never;
    const { q, cursor, limit, merged } = c.req.valid("query");
    const page = await listPeople(c.env.DB, q, cursor, limit ?? 50, merged === "1");
    return c.json({ people: await withRankInfo(c.env.DB, page.items, issuer(c)), next_cursor: page.next_cursor }, 200);
  });

  app.openapi(
    R.createRoute_,
    async (c) => {
      const who = await gate(c, "person.create", true);
      if (who instanceof Response) return who as never;
      if (who.kind !== "staff") return asStaff(c, who) as never;
      const db = c.env.DB;
      const now = deps.now();
      const v = await validatePerson(db, c.req.valid("json") as Record<string, unknown>, now, true);
      if (!v.ok) return invalid(c, v) as never;
      const taken = await nameTaken(db, [v.values.display_name!, ...(v.values.aliases ?? [])], null);
      if (taken) return dupName(c, taken) as never;
      await normalizeUplines(db, v.values);
      const { id, stmts } = insertPersonStatements(db, v.values, who.appId, now);
      try {
        await db.batch([...stmts, audit(c, who, "person.create", id, { fields: v.sent.join(",") })]);
      } catch (e) {
        if (isTransient(e)) throw e; // 連不上資料庫不是「名字重複」
        const again = await nameTaken(db, [v.values.display_name!, ...(v.values.aliases ?? [])], null);
        return (again ? dupName(c, again) : c.json(errorBody("duplicate_name", "這個名字已經有人用了", c.get("requestId")), 409)) as never;
      }
      if (v.values.job_title?.length) await recordTerms(db, "job_title", v.values.job_title, now);
      await notifyAll(c, await rewriteNameMap(db, new Map((v.values.aliases ?? []).map((a) => [nameKey(a), v.values.display_name!])), now));
      await linkCouplePeople(db);
      return c.json(await one(c, id), 201);
    },
    badBody,
  );

  app.openapi(
    R.lookupRoute,
    async (c) => {
      const who = await gate(c, "person.lookup", false);
      if (who instanceof Response) return who as never;
      const { ids = [], display_names = [] } = c.req.valid("json");
      if (ids.length + display_names.length > PEOPLE_LOOKUP_MAX) return c.json(errorBody("invalid_field", `一次最多 ${PEOPLE_LOOKUP_MAX} 筆`, c.get("requestId"), { reason: "too_many" }), 422) as never;
      if (who.kind === "service" && !(await allowed(c.env.RL_READ, `svc-people:${who.appId}`))) {
        c.header("retry-after", "60");
        return c.json(errorBody("rate_limited", "Too many requests", c.get("requestId"), { retry_after: 60 }), 429) as never;
      }
      return c.json(await lookupPeople(c.env.DB, ids, display_names, issuer(c)), 200);
    },
    badBody,
  );

  app.openapi(
    R.importRoute,
    async (c) => {
      const who = await gate(c, "person.import", true);
      if (who instanceof Response) return who as never;
      if (who.kind !== "staff") return asStaff(c, who) as never;
      const db = c.env.DB;
      const now = deps.now();
      const { items } = c.req.valid("json");
      const results: { index: number; person_id: string; created: boolean }[] = [];
      const failed: { index: number; display_name: string | null; field_key: string; reason: string; message: string }[] = [];
      const titles = new Set<string>();
      const renames = new Map<string, string>();
      let created = 0;
      let updated = 0;
      for (let i = 0; i < items.length; i++) {
        const item = items[i] as Record<string, unknown>;
        const name = typeof item.display_name === "string" ? item.display_name : null;
        const extra = Object.keys(item).filter((k) => !(Fields.shape as Record<string, unknown>)[k]);
        if (extra.length) {
          failed.push({ index: i, display_name: name, field_key: extra[0]!, reason: "unknown_field", message: "不認得的欄位" });
          continue;
        }
        const v = await validatePerson(db, item, now, true);
        if (!v.ok) {
          failed.push({ index: i, display_name: name, field_key: v.field_key, reason: v.reason, message: v.message });
          continue;
        }
        await normalizeUplines(db, v.values);
        const display = v.values.display_name!;
        const existing = await personByName(db, display);
        if (existing?.merged_into) {
          failed.push({ index: i, display_name: name, field_key: "display_name", reason: "already_merged", message: "這個人已經綁定會員，不能更新" });
          continue;
        }
        const pid = existing?.id ?? null;
        const aliases = existing ? [...new Set([...toPerson(existing).aliases, ...(v.values.aliases ?? [])])].filter((a) => nameKey(a) !== nameKey(existing.display_name)) : (v.values.aliases ?? []);
        const taken = await nameTaken(db, [display, ...aliases], pid);
        if (taken) {
          failed.push({ index: i, display_name: name, field_key: "aliases", reason: "duplicate_name", message: `「${taken.name}」已經是「${taken.display_name}」的名字或其他寫法` });
          continue;
        }
        if (existing) {
          const sent = v.sent.filter((k) => k !== "display_name");
          if (sent.length) await db.batch(updatePersonStatements(db, existing.id, { ...v.values, aliases }, sent, { display_name: existing.display_name, aliases }, now));
          results.push({ index: i, person_id: existing.id, created: false });
          updated++;
          for (const a of aliases) renames.set(nameKey(a), existing.display_name);
        } else {
          const { id, stmts } = insertPersonStatements(db, v.values, who.appId, now);
          await db.batch(stmts);
          results.push({ index: i, person_id: id, created: true });
          created++;
          for (const a of aliases) renames.set(nameKey(a), display);
        }
        for (const t of v.values.job_title ?? []) titles.add(t);
      }
      if (titles.size) await recordTerms(db, "job_title", [...titles], now);
      await notifyAll(c, await rewriteNameMap(db, renames, now));
      await linkCouplePeople(db);
      await audit(c, who, "person.import", "people", { created: String(created), updated: String(updated), failed: String(failed.length) }).run();
      return c.json({ results, failed, created, updated }, 200);
    },
    badBody,
  );

  app.openapi(R.getRoute_, async (c) => {
    const who = await gate(c, "person.get", false);
    if (who instanceof Response) return who as never;
    const g = await getPerson(c.env.DB, c.req.valid("param").person_id);
    if (!g) return c.json(errorBody("not_found", "人名簿上找不到這個人", c.get("requestId")), 404) as never;
    return c.json((await withRankInfo(c.env.DB, [g], issuer(c)))[0], 200);
  });

  app.openapi(
    R.putRoute,
    async (c) => {
      const who = await gate(c, "person.update", true);
      if (who instanceof Response) return who as never;
      if (who.kind !== "staff") return asStaff(c, who) as never;
      const db = c.env.DB;
      const now = deps.now();
      const g = await getPerson(db, c.req.valid("param").person_id);
      if (!g) return c.json(errorBody("not_found", "人名簿上找不到這個人", c.get("requestId")), 404) as never;
      if (g.merged_into) return c.json(errorBody("already_merged", "這個人已經綁定會員，資料以會員中心為準", c.get("requestId"), { member_id: g.merged_into }), 409) as never;
      const v = await validatePerson(db, c.req.valid("json") as Record<string, unknown>, now, false);
      if (!v.ok) return invalid(c, v) as never;
      if (!v.sent.length) return c.json(errorBody("invalid_field", "請至少送一個要修改的欄位", c.get("requestId"), { reason: "empty" }), 422) as never;
      const cur = toPerson(g);
      const display = v.values.display_name ?? cur.display_name;
      const renamed = nameKey(display) !== nameKey(cur.display_name);
      let aliases = v.values.aliases ?? cur.aliases;
      // 改名時舊名字自動變成其他寫法（之前打過舊名字的人照樣對得到）；新名字不會同時是其他寫法。
      if (renamed && !aliases.some((a) => nameKey(a) === nameKey(cur.display_name))) aliases = [...aliases, cur.display_name];
      aliases = aliases.filter((a) => nameKey(a) !== nameKey(display)).slice(0, 20);
      const sent = [...v.sent];
      if (renamed && !sent.includes("aliases")) sent.push("aliases");
      const taken = await nameTaken(db, [display, ...aliases], g.id);
      if (taken) return dupName(c, taken) as never;
      await normalizeUplines(db, v.values);
      try {
        await db.batch([...updatePersonStatements(db, g.id, { ...v.values, aliases }, sent, { display_name: display, aliases }, now), audit(c, who, "person.update", g.id, { fields: v.sent.join(",") })]);
      } catch (e) {
        if (isTransient(e)) throw e; // 連不上資料庫不是「名字重複」
        const again = await nameTaken(db, [display, ...aliases], g.id);
        return (again ? dupName(c, again) : c.json(errorBody("duplicate_name", "這個名字已經有人用了", c.get("requestId")), 409)) as never;
      }
      if (v.values.job_title?.length) await recordTerms(db, "job_title", v.values.job_title, now);
      // 已存的上手值：舊名字與新加的其他寫法 → 新名字；連到這個人的夫妻跟著改名。
      const oldKeys = new Set(cur.aliases.map(nameKey));
      const map = new Map<string, string>();
      for (const a of aliases) if (!oldKeys.has(nameKey(a)) || renamed) map.set(nameKey(a), display);
      const changed = await rewriteNameMap(db, map, now);
      if (renamed) for (const [m, f] of await renamePersonInCouples(db, g.id, display, actorOf(c, who), now)) changed.set(m, [...(changed.get(m) ?? []), ...f]);
      await notifyAll(c, changed);
      await linkCouplePeople(db);
      return c.json(await one(c, g.id), 200);
    },
    badBody,
  );

  app.openapi(R.deleteRoute, async (c) => {
    const who = await gate(c, "person.delete", true);
    if (who instanceof Response) return who as never;
    if (who.kind !== "staff") return asStaff(c, who) as never;
    const db = c.env.DB;
    const g = await getPerson(db, c.req.valid("param").person_id);
    if (!g) return c.json(errorBody("not_found", "人名簿上找不到這個人", c.get("requestId")), 404) as never;
    await db.batch([
      db.prepare("DELETE FROM people_keys WHERE person_id = ?").bind(g.id),
      db.prepare("DELETE FROM people WHERE id = ?").bind(g.id),
      ...forgetPersonStatements(db, g.id),
      audit(c, who, "person.delete", g.id),
    ]);
    return c.json({ deleted: true as const }, 200);
  });

  app.openapi(
    R.mergeRoute,
    async (c) => {
      const who = await gate(c, "person.merge", true);
      if (who instanceof Response) return who as never;
      if (who.kind !== "staff") return asStaff(c, who) as never;
      const rid = c.get("requestId");
      const now = deps.now();
      const db = c.env.DB;
      const { member_id, take_from_person } = c.req.valid("json");
      const unknown = take_from_person.filter((k) => !(MERGE_FIELDS as readonly string[]).includes(k));
      if (unknown.length) return c.json(errorBody("invalid_field", "不認得的欄位", rid, { field_key: "take_from_person", reason: "unknown_field", fields: unknown }), 422) as never;
      const take = [...new Set(take_from_person)] as (typeof MERGE_FIELDS)[number][];
      const g = await getPerson(db, c.req.valid("param").person_id);
      if (!g) return c.json(errorBody("not_found", "人名簿上找不到這個人", rid), 404) as never;
      if (g.merged_into) return c.json(errorBody("already_merged", "這個人已經綁定會員", rid, { member_id: g.merged_into }), 409) as never;
      const target = await getMember(db, member_id);
      if (!target || target.status !== "active") return c.json(errorBody("not_found", "找不到這位會員", rid), 404) as never;
      const p = toPerson(g);
      if (take.includes("join_date") && p.join_date && !/^\d{4}-\d{2}-\d{2}$/.test(p.join_date))
        return c.json(errorBody("invalid_field", "加入日期只有年份，會員的加入日期需要完整日期；請先補齊日期，或不要帶這個欄位", rid, { field_key: "join_date", reason: "year_only" }), 422) as never;
      const ctx = { appId: who.appId, requestId: rid, now };
      const w = { memberId: member_id, actorId: who.memberId, appId: who.appId ?? "central", requestId: rid, now };
      const stmts: D1PreparedStatement[] = [];
      for (const k of take) {
        if (k === "legal_name") stmts.push(...writeFieldStatements(db, "legal_name", p.legal_name, w));
        else if (k === "job_title") stmts.push(...writeFieldStatements(db, "job_title", p.job_title, w));
        else if (k === "non_amway") stmts.push(db.prepare("UPDATE members SET amway_enabled = ?, updated_at = ? WHERE id = ?").bind(p.non_amway ? 0 : 1, taipeiIso(now), member_id));
        else stmts.push(...(await staffAdjustStatements(db, member_id, k, (p as Record<string, unknown>)[k] as string | null, who.memberId, ctx)).stmts);
      }
      stmts.push(...markMergedStatements(db, g.id, member_id, now));
      stmts.push(audit(c, who, "person.merge", g.id, { member_id, fields: take.join(",") }));
      await db.batch(stmts); // one transaction: the member's data and the merged mark together
      await mergePersonInCouples(db, g.id, member_id, actorOf(c, who), now);
      if (p.job_title?.length && take.includes("job_title")) await recordTerms(db, "job_title", p.job_title, now);
      const changed = take.filter((k) => k !== "non_amway");
      if (changed.length) await notifyProfileChanged(c, deps, member_id, changed);
      const member = (await assistProfiles(db, [member_id])).get(member_id) ?? null;
      return c.json({ person_id: g.id, member_id, taken: take, member }, 200);
    },
    badBody,
  );
}

/**
 * App routes: reads with any registered App's service token; writes (and reads) with the member token of someone holding
 * 管理非會員人名簿, signed in to an App. Fail closed; a refused member is audited.
 */
export function registerPeopleRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  registerPeopleSet(app, deps, APP_ROUTES, async (c, action, write) => {
    const rid = c.get("requestId");
    const iss = resolveIssuer(c.env, c.req.url);
    const authorization = c.req.header("authorization");
    c.header("cache-control", "no-store");
    if (!write) {
      const svc = await checkServiceToken(c.env, deps, iss, authorization);
      if (svc) return { kind: "service", appId: svc };
    }
    const r = await checkAccessToken(c.env, deps, iss, authorization);
    if (!r.ok) {
      c.header("www-authenticate", 'Bearer realm="hglobal-id"');
      return c.json(errorBody("unauthenticated", "A valid access token is required", rid), 401);
    }
    const memberId = r.ctx.memberId;
    const db = c.env.DB;
    const refuse = async (reason: string, message: string) => {
      await auditStatement(db, { actorType: "member", actorId: memberId, action, result: "denied", appId: r.ctx.appId ?? null, requestId: rid, detail: { reason } }, deps.now()).run();
      return c.json(errorBody("forbidden", message, rid), 403);
    };
    if (!r.ctx.appId) return refuse("not_an_app", "只有 App 內登入的會員可以使用");
    const [me, roles, grants] = await Promise.all([getMember(db, memberId), rolesOf(db, memberId), grantsOfMember(db, memberId)]);
    if (!me || me.status !== "active") return refuse("inactive", "帳號不可用");
    if (!can(roles, "people.manage", grants)) return refuse("no_permission", "只有超級管理員可以管理非會員人名簿");
    if (!(await allowed(write ? c.env.RL_WRITE : c.env.RL_READ, `${write ? "w" : "r"}:${memberId}`))) {
      c.header("retry-after", "60");
      return c.json(errorBody("rate_limited", "Too many requests", rid, { retry_after: 60 }), 429);
    }
    return { kind: "staff", memberId, appId: r.ctx.appId };
  });
}

/** Central's back office (人名簿 page): staff session with 管理非會員人名簿. Register after the /v1/admin/* sign-in check. */
export function registerPeopleOfficeRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  registerPeopleSet(app, deps, OFFICE_ROUTES, async (c, action) => {
    const st = c.get("staff");
    const rid = c.get("requestId");
    if (!can(st.roles, "people.manage", st.grants)) {
      await auditStatement(c.env.DB, { actorType: "staff", actorId: st.memberId, action, result: "denied", appId: null, requestId: rid, detail: { reason: "no_permission" } }, deps.now()).run();
      return c.json(errorBody("forbidden", "Not permitted for your role", rid, { required_permission: "people.manage" }), 403);
    }
    return { kind: "staff", memberId: st.memberId, appId: null };
  });
}
