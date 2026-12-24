// Amway area APIs (integration instruction pack, section 4) and in-site notifications.
import { shortRank } from "../amway/rank-short";
import { rankPartners } from "../db/rank-sync";
import { COUPLE_MODE, coupleValue } from "../db/couples";
import { getFieldDefinition } from "../profile/definitions";
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { getMember } from "../db/identity";
import { isHglobalMember, isHglobalRows, listOptions, readAmwayFields, setAmwayEnabled, writeAmwayField } from "../db/amway";
import { canonicalTerms, recordTerms } from "../db/vocab";
import { rememberRandomNumber, resetRandomNumber } from "../db/member-numbers";
import { getActiveBinding, unbindSpouse } from "../db/spouse";
import { amwayDefault, isForcedPublic, visibilityOf } from "../profile/visibility";
import { readProfile } from "../db/profile";
import { isPool } from "../vocab/terms";
import { loadLayout } from "../db/layout";
import { badgeFor, badgesOfRank, effectiveSet, isSetId, loadGallery, memberBadgeSet, setMemberBadgeSet, type BadgeGallery } from "../db/rank-badges";
import { resolveIssuer } from "../oidc/config";
import { AMWAY_FIELDS, HGLOBAL_CENTER_MESSAGE, HGLOBAL_CENTER_WORDS, NEWCOMER_FIELDS, REFERRAL_DETAIL, UNKNOWN_FIELDS, UNKNOWN_TERM, amwayMissing, getAmwayField, isPlaceholder, isNotFixed, isUnknown, validateAmwayValue, type AmwayValue } from "../amway/fields";
import { rankEnglishName } from "../amway/rank-codes";
import { bearerAuth, missingScope } from "./auth";
import { taipeiIso } from "../lib/time";
import { kickDelivery, notifyProfileChanged } from "../webhooks/notify";
import { restoreOwnNumbers } from "../db/member-numbers";
import { watchHglobal } from "../db/hglobal";

const security = [{ bearer: [] }];
const common = { 401: err("unauthenticated"), 403: err("forbidden (scope) or amway_disabled") };

const AmwayValueSchema = z
  .union([z.string(), z.boolean(), z.object({ option: z.string(), custom_text: z.string().nullable() }), z.null()])
  .openapi("AmwayValue");
const StatusSchema = z.enum(["pending", "approved", "rejected", "not_required"]);
const FieldStateSchema = z.object({ value: AmwayValueSchema, pending_value: AmwayValueSchema, status: StatusSchema, updated_at: z.string().nullable() });

const definitionsRoute = createRoute({
  method: "get",
  path: "/v1/amway/field-definitions",
  tags: ["amway"],
  summary: "Amway field definitions and option lists in the order the super admin set (cache up to 5 minutes). Rank options are in ladder order; each `value` is the official English name with `_` (`Founders_Platinum`) and carries `short_label` (the label shortened for display, 杜杜龍 2026-12-11: 全球獎銜→GAR , 執行專才鑽石→EDC, 創辦人→F.; e.g. 全球獎銜創辦人執行專才鑽石 → GAR F.EDC; use it in lists, filters and dropdowns, the full label on a member's own card; never store it), `label_en` (the same name with spaces for display, e.g. `Founders Platinum`; `12% Basic` for the percent ranks; null for none), `badge_url` (the public absolute address of its badge picture, or null when the rank has none) and `badge` ({set, width, height, art_top, art_bottom, art_left, art_right, plate_width, plate_display, ref_height}: the picture's own size, where the artwork sits in it (top, bottom, left and right edge; Apps show only the artwork, ADR 0049), the badge's own width along its tilted edge and how wide that is shown for its set on the App base width 48 (ADR 0051), the range including the soft shadow `full_left`/`full_top`/`full_right`/`full_bottom` (alpha > 0; Apps show it whole, never clipped, ADR 0052), and the tallest picture of its badge set, or null) for the calling member's badge set (`badge_set`); `badges` gives the same for every set in set order (`[{set, badge_url, badge}]`, null where that set has no picture). Top level `badge_set` (the member's set) and `badge_sets` (every set, default first marked). Apps only read these; they keep no badge gallery of their own.",
  security,
  responses: { 200: { description: "Definitions", content: json(z.record(z.string(), z.unknown()).openapi("AmwayFieldDefinitions")) }, ...common },
});
const meRoute = createRoute({
  method: "get",
  path: "/v1/me/amway",
  tags: ["amway"],
  summary: "My Amway data and review status (do not cache)",
  security,
  responses: {
    200: {
      description: "State",
      content: json(
        z
          .object({
            enabled: z.boolean(),
            hglobal_systems: z.array(z.string()).openapi({ description: "Training-system words marked as H-Global1985 (the edit page switches the regional center to its list while one of them is chosen)" }),
            hglobal: z.boolean().openapi({ description: "The training system (effective or pending) is a term marked as H-Global1985: the regional education center offers its own related words (field definition suggest_when_hglobal)." }),
            missing: z.array(z.string()).openapi({ description: "Required Amway fields still empty (saved values), in screen order: rank, education_system, education_center only while the system is 寰宇 (with any other system the center is 無 automatically), and after_meeting_group (會後會小組白金領導人, always required; 無 and 不固定 count as filled in). Empty while 我是Amway會員 is off. 無 counts as filled in." }),
            fields: z.record(z.string(), FieldStateSchema.extend({ visibility: z.enum(["public", "private"]) })),
            award_synced_with: z.string().nullable().openapi({ description: "Couple rank sync (ADR 0055): the spouse's member_id, or the spouse's name when not registered, or null. Show 「與配偶同步」 next to the rank." }),
          })
          .openapi("MyAmway"),
      ),
    },
    ...common,
  },
});
const enabledRoute = createRoute({
  method: "put",
  path: "/v1/me/amway/enabled",
  tags: ["amway"],
  summary: "Turn 「我是Amway會員」 on or off at once, no confirmation step (off keeps the data, pauses eligibility and gives the member back the same fixed random member number (first time: a new one that is then remembered))",
  security,
  request: { body: { required: true, content: json(z.object({ enabled: z.boolean() })) } },
  responses: { 200: { description: "Saved", content: json(z.object({ enabled: z.boolean(), member_number: z.array(z.object({ country: z.string(), number: z.string() })).optional().openapi({ description: "Present when turned off: the member's fixed random member number; when turned on, present only if the member's own number was restored (2026-12-16) (only Amway members keep a number of their own choosing; a bound spouse is unbound first)." }) })) }, ...common, 422: err("invalid_field") },
});
const fieldRoute = createRoute({
  method: "put",
  path: "/v1/me/amway/fields/{field_key}",
  tags: ["amway"],
  summary: "Write one Amway field. Reviewed fields stay pending (old value effective) until approved.",
  security,
  request: { params: z.object({ field_key: z.string().max(64) }), body: { required: true, content: json(z.object({ value: AmwayValueSchema, referrer_member_id: z.string().max(64).nullable().optional().openapi({ description: "Only for education_center (邀請註冊, 2026-12-15): the central member_id of the member who invited this one. When this is the member's first center ever (never approved, never sent for review), the referrer is another active member, and the referrer's currently approved center equals `value`, the center is approved at once (status approved, no review). Otherwise it is ignored and the normal review applies. Ignored for every other field." }) })) } },
  responses: { 200: { description: "Saved. `updated_members`: every member whose value changed with this save (for rank: the spouse too, ADR 0055); refresh those, do not work it out yourself.", content: json(FieldStateSchema.extend({ field_key: z.string(), updated_members: z.array(z.string()) })) }, ...common, 404: err("not_found"), 422: err("invalid_field (details.reason; education_system text containing a 寰宇 center word: use_hglobal_center)") },
});

const NotificationSchema = z
  .object({ id: z.string(), kind: z.string(), title: z.string(), body: z.string(), created_at: z.string(), read: z.boolean(), actions: z.array(z.string()) })
  .openapi("Notification");
const notificationsRoute = createRoute({
  method: "get",
  path: "/v1/me/notifications",
  tags: ["notifications"],
  summary: "My in-site notifications (latest 50)",
  security,
  responses: { 200: { description: "Notifications", content: json(z.object({ notifications: z.array(NotificationSchema), unread: z.number().int() })) }, ...common },
});
const readRoute = createRoute({
  method: "post",
  path: "/v1/me/notifications/{id}/read",
  tags: ["notifications"],
  summary: "Mark a notification as read",
  security,
  request: { params: z.object({ id: z.string().max(64) }) },
  responses: { 200: { description: "Marked", content: json(z.object({ read: z.literal(true) })) }, ...common, 404: err("not_found") },
});

const readAllRoute = createRoute({
  method: "post",
  path: "/v1/me/notifications/read-all",
  tags: ["notifications"],
  summary: "Mark all my notifications as read",
  security,
  responses: { 200: { description: "Marked", content: json(z.object({ read: z.literal(true) })) }, ...common },
});

const BadgeSetSchema = z.object({ id: z.string(), label: z.string(), is_default: z.boolean() }).openapi("BadgeSet");
const BadgeSetsSchema = z.object({ default: z.string(), sets: z.array(BadgeSetSchema) });
const badgeSetsRoute = createRoute({
  method: "get",
  path: "/v1/badge-sets",
  tags: ["amway"],
  summary: "Every badge set (獎章版本) in display order; the default set is the one members see until they choose. Public, no token (cache up to 5 minutes).",
  responses: { 200: { description: "Sets", content: json(BadgeSetsSchema) } },
});
const myBadgeSetRoute = createRoute({
  method: "get",
  path: "/v1/me/badge-set",
  tags: ["amway"],
  summary: "The badge set the member sees (`set`) and whether it is their own choice (`chosen`: false = the default). Needs amway.read. Do not cache.",
  security,
  responses: { 200: { description: "Choice", content: json(BadgeSetsSchema.extend({ set: z.string(), chosen: z.boolean() })) }, ...common },
});
const putBadgeSetRoute = createRoute({
  method: "put",
  path: "/v1/me/badge-set",
  tags: ["amway"],
  summary: "Choose the badge set (獎章版本) the member likes; every App then shows the badges this member sees in it (their own and everyone else's; it only changes what this member sees, ADR 0049). `set` null = back to the default. Needs amway.write.",
  security,
  request: { body: { required: true, content: json(z.object({ set: z.string().max(40).nullable() })) } },
  responses: { 200: { description: "Saved", content: json(BadgeSetsSchema.extend({ set: z.string(), chosen: z.boolean() })) }, ...common, 422: err("invalid_field (details.reason: unknown_set)") },
});

const setsOut = (g: BadgeGallery) => g.sets.map((s) => ({ id: s.id, label: s.label, is_default: s.is_default }));

export function registerAmwayRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.use("/v1/amway/*", bearerAuth(deps));

  app.openapi(definitionsRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    const [options, layout, gallery, chosen] = await Promise.all([listOptions(c.env.DB), loadLayout(c.env.DB), loadGallery(c.env.DB), memberBadgeSet(c.env.DB, c.get("auth").memberId)]);
    const issuer = resolveIssuer(c.env, c.req.url);
    const set = effectiveSet(gallery, chosen);
    // Rank options also carry their badge in the member's badge set (null when the rank has none) and in every set; the other lists are unchanged.
    const optionsOf = (key: string) =>
      key === "rank"
        ? (options.get(key) ?? []).map((o) => ({ ...o, short_label: shortRank(o.label), label_en: rankEnglishName(o.value), ...badgeFor(issuer, gallery, set, o.value), badges: badgesOfRank(issuer, gallery, o.value) }))
        : (options.get(key) ?? []);
    c.header("cache-control", "private, max-age=300");
    return c.json(
      {
        enabled_label: "我是Amway會員",
        badge_set: set,
        badge_sets: setsOut(gallery),
        non_amway_label: "非安麗會員",
        // 安麗新朋友（杜杜龍 2026-12-14）：勾了以後只顯示、只要求這幾個欄位；四個欄位可以存專用值「不知道」。
        newcomer: { field: "amway_newcomer", fields: NEWCOMER_FIELDS, unknown_value: UNKNOWN_TERM, unknown_fields: UNKNOWN_FIELDS },
        fields: AMWAY_FIELDS.map((f) => ({
          key: f.key,
          order: layout.get(f.key) ?? f.order,
          label: f.label,
          ...(f.help ? { help: f.help } : {}),
          type: f.type,
          ...(f.max_length ? { max_length: f.max_length } : {}),
          ...(f.type === "select" || f.type === "select_or_custom" ? { options: optionsOf(f.key) } : {}),
          ...(f.suggest ? { suggest: f.suggest } : {}),
          ...(COUPLE_MODE[f.key] ? { couple_mode: COUPLE_MODE[f.key] } : {}),
          ...(f.suggest_when_hglobal ? { suggest_when_hglobal: true } : {}),
          ...(f.key === "education_system" ? { hglobal_center_words: HGLOBAL_CENTER_WORDS, hglobal_center_message: HGLOBAL_CENTER_MESSAGE } : {}),
          ...(UNKNOWN_FIELDS.includes(f.key) ? { unknown_value: UNKNOWN_TERM } : {}),
          ...(f.key === "app_referral_detail" ? { detail_of: "app_referral", detail_when: Object.entries(REFERRAL_DETAIL).map(([option, d]) => ({ option, label: d.label, suggest: d.pool })) } : {}),
          visible_when: f.visible_when,
          read_only: false,
          scope: "amway.write",
          visibility: isForcedPublic(f.key) ? { configurable: false, default: "public" } : f.private_only ? { configurable: false, default: "private" } : { configurable: true, default: amwayDefault(f.key) },
          status_labels: { pending: "等待審核中", approved: "已審核", rejected: "未通過審核", not_required: "" },
        })),
      },
      200,
    );
  });

  app.openapi(badgeSetsRoute, async (c) => {
    const g = await loadGallery(c.env.DB);
    c.header("cache-control", "public, max-age=300");
    c.header("access-control-allow-origin", "*");
    return c.json({ default: g.defaultSet, sets: setsOut(g) }, 200);
  });

  app.openapi(myBadgeSetRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    const [g, chosen] = await Promise.all([loadGallery(c.env.DB), memberBadgeSet(c.env.DB, c.get("auth").memberId)]);
    const set = effectiveSet(g, chosen);
    c.header("cache-control", "no-store");
    return c.json({ set, chosen: !!chosen && chosen === set, default: g.defaultSet, sets: setsOut(g) }, 200);
  });

  app.openapi(putBadgeSetRoute, async (c) => {
    const denied = missingScope(c, ["amway.write"]);
    if (denied) return denied as never;
    const { memberId, clientId } = c.get("auth");
    const want = c.req.valid("json").set;
    const g = await loadGallery(c.env.DB);
    const set = want ?? g.defaultSet;
    if (!isSetId(set) || !g.sets.some((s) => s.id === set))
      return c.json(errorBody("invalid_field", "沒有這個獎章版本", c.get("requestId"), { field_key: "set", reason: "unknown_set" }), 422) as never;
    const isDefault = want === null;
    await setMemberBadgeSet(c.env.DB, memberId, set, isDefault, { memberId, requestId: c.get("requestId"), now: new Date(), appId: clientId });
    return c.json({ set, chosen: !isDefault, default: g.defaultSet, sets: setsOut(g) }, 200);
  });

  app.openapi(meRoute, async (c) => {
    const denied = missingScope(c, ["amway.read"]);
    if (denied) return denied as never;
    const { memberId } = c.get("auth");
    // One trip to the database (the five reads used to run one after another).
    const [member, rows, { visibility }, hg] = await Promise.all([
      getMember(c.env.DB, memberId),
      readAmwayFields(c.env.DB, memberId),
      readProfile(c.env.DB, memberId),
      c.env.DB.prepare("SELECT term, norm FROM vocab_terms WHERE pool = 'education_system' AND hglobal = 1 ORDER BY term").all<{ term: string; norm: string }>(),
    ]);
    const fields: Record<string, { value: AmwayValue; pending_value: AmwayValue; status: string; updated_at: string | null; visibility: "public" | "private" }> = {};
    for (const f of AMWAY_FIELDS) {
      const r = rows.get(f.key);
      const vis = f.private_only ? "private" : visibilityOf(f.key, visibility.get(f.key), amwayDefault(f.key));
      fields[f.key] = r ? { value: r.value, pending_value: r.pending_value, status: r.status, updated_at: r.updated_at, visibility: vis } : { value: f.type === "boolean" ? false : null, pending_value: null, status: "not_required", updated_at: null, visibility: vis };
    }
    const hglobal = isHglobalRows(rows, new Set((hg.results ?? []).map((x) => x.norm)));
    const filled = (k: string) => fields[k]?.value != null || fields[k]?.pending_value != null;
    const enabled = member?.amway_enabled === 1;
    const newcomer = enabled && fields.amway_newcomer?.value === true;
    const sysNow = fields.education_system?.pending_value ?? fields.education_system?.value;
    const missing = amwayMissing({
      enabled,
      rank: filled("rank"),
      system: filled("education_system"),
      hglobal,
      center: filled("education_center"),
      meetingGroup: filled("after_meeting_group"),
      ...(newcomer ? { newcomer: { joinDate: filled("join_date"), platinum: filled("upline_platinum"), diamond: filled("upline_diamond"), referral: filled("app_referral"), systemUnknown: isUnknown(sysNow) } } : {}),
    });
    const award_synced_with = (await rankPartners(c.env.DB, [memberId])).get(memberId) ?? null;
    return c.json({ enabled, hglobal, hglobal_systems: (hg.results ?? []).map((x) => x.term), missing, fields, award_synced_with }, 200) as never; // status 是固定的幾種狀態，但讀出來的型別是文字（zod 4 型別較嚴）
  });

  app.openapi(enabledRoute, async (c) => {
    const denied = missingScope(c, ["amway.write"]);
    if (denied) return denied as never;
    const { enabled } = c.req.valid("json");
    const { memberId, clientId } = c.get("auth");
    const now = deps.now();
    // Turning it on: remember the system's random number (once) so turning it off later brings back the same one.
    if (enabled) await rememberRandomNumber(c.env.DB, memberId);
    await setAmwayEnabled(c.env.DB, memberId, enabled, { appId: clientId, requestId: c.get("requestId"), now });
    if (enabled) {
      // 切回安麗會員：自動還原本人輸入過的編號（ADR 0067）。
      const back = await restoreOwnNumbers(c.env.DB, memberId, now, c.get("requestId"), clientId);
      if (back.restored) await notifyProfileChanged(c, deps, memberId, ["member_number"]);
      if (await watchHglobal(c.env.DB, now, [memberId])) kickDelivery(c, deps);
      return c.json(back.numbers ? { enabled, member_number: back.numbers } : { enabled }, 200);
    }
    await c.env.DB.prepare("UPDATE members SET number_unknown = 0 WHERE id = ?").bind(memberId).run(); // 「不知道編號」只屬於安麗會員消費者（ADR 0063）
    // 非安麗會員：安麗新朋友一併取消（杜杜龍 2026-12-14）。
    await writeAmwayField(c.env.DB, memberId, "amway_newcomer", false, { appId: clientId, requestId: c.get("requestId"), now });
    // Turning it off: the member number becomes a fresh random one (a couple bound by an Amway number is unbound first).
    const binding = await getActiveBinding(c.env.DB, memberId);
    if (binding) await unbindSpouse(c.env.DB, { memberId, binding, fallbackCountry: "TW", appId: clientId, requestId: c.get("requestId"), now });
    const member_number = await resetRandomNumber(c.env.DB, memberId, now, c.get("requestId"));
    if (await watchHglobal(c.env.DB, now, [memberId])) kickDelivery(c, deps);
    return c.json({ enabled, member_number }, 200);
  });

  app.openapi(fieldRoute, async (c) => {
    const { field_key } = c.req.valid("param");
    const def = getAmwayField(field_key);
    if (!def) return c.json(errorBody("not_found", "Unknown field", c.get("requestId"), { field_key }), 404);
    const denied = missingScope(c, ["amway.write"]);
    if (denied) return denied as never;
    const { memberId, clientId } = c.get("auth");
    const member = await getMember(c.env.DB, memberId);
    if (member?.amway_enabled !== 1) {
      return c.json(errorBody("amway_disabled", "請先取消勾選「非安麗會員」", c.get("requestId")), 403);
    }
    const options = (await listOptions(c.env.DB)).get(field_key) ?? [];
    const v = validateAmwayValue(def, c.req.valid("json").value, options, deps.now());
    if (!v.ok) return c.json(errorBody("invalid_field", v.message, c.get("requestId"), { field_key, reason: v.reason }), 422);
    // Free-text fields: an existing spelling in the vocabulary wins, and the typed word is remembered.
    let pool = def.suggest && isPool(def.suggest) ? def.suggest : null;
    // 如何得知此 App 的補充說明：只有「朋友介紹」「Line群組」可以填；關聯詞池跟著選項。
    if (field_key === "app_referral_detail" && v.value !== null) {
      const ref = (await readAmwayFields(c.env.DB, memberId)).get("app_referral")?.value;
      const d = typeof ref === "string" ? REFERRAL_DETAIL[ref] : undefined;
      if (!d) return c.json(errorBody("invalid_field", "只有選「朋友介紹」或「Line群組」時才能填寫", c.get("requestId"), { field_key, reason: "not_applicable" }), 422);
      pool = d.pool;
    }
    // 上手白金、上手鑽石：夫妻任一人的名字一律存夫妻的 display；舊的 display 換成目前的（ADR 0054）。
    v.value = (await coupleValue(c.env.DB, field_key, v.value)) as typeof v.value;
    // The regional center vocabulary belongs to H-Global1985 members only; for everyone else the field is plain text.
    if (pool && typeof v.value === "string" && !isPlaceholder(v.value) && !isNotFixed(v.value) && (!def.suggest_when_hglobal || (await isHglobalMember(c.env.DB, memberId)))) {
      v.value = (await canonicalTerms(c.env.DB, pool, [v.value]))[0] ?? v.value;
      await recordTerms(c.env.DB, pool, [v.value], deps.now());
    }
    const r = await writeAmwayField(c.env.DB, memberId, field_key, v.value, { appId: clientId, requestId: c.get("requestId"), now: deps.now() }, { referrerMemberId: field_key === "education_center" ? c.req.valid("json").referrer_member_id : null });
    if (!r.ok) return c.json(errorBody("invalid_field", r.message, c.get("requestId"), { field_key, reason: r.reason }), 422);
    // 是不是寰宇、身份改變時立刻通知 App（ADR 0066）；其他寫入途徑由每 5 分鐘的排程發現。
    const hgChanged = ["education_system", "education_center", "amway_newcomer"].includes(field_key) ? await watchHglobal(c.env.DB, deps.now(), [memberId]) : 0;
    if (r.updated_members.length > 1 || hgChanged) kickDelivery(c, deps);
    // 不再是安麗會員消費者：「不知道編號」取消，回到「還沒輸入編號」（ADR 0063）。
    if (field_key === "amway_newcomer" && r.row.value !== true) {
      await c.env.DB.prepare("UPDATE members SET number_unknown = 0 WHERE id = ?").bind(memberId).run();
      // 不再是消費者：用的若是系統編號，自動還原本人輸入過的編號（ADR 0067）。
      if ((await restoreOwnNumbers(c.env.DB, memberId, deps.now(), c.get("requestId"), clientId)).restored) await notifyProfileChanged(c, deps, memberId, ["member_number"]);
    }
    // 換成不需要補充說明的選項（或清空）：補充說明一併清掉。
    if (field_key === "app_referral" && !(typeof r.row.value === "string" && REFERRAL_DETAIL[r.row.value])) await writeAmwayField(c.env.DB, memberId, "app_referral_detail", null, { appId: clientId, requestId: c.get("requestId"), now: deps.now() });
    return c.json({ field_key, value: r.row.value, pending_value: r.row.pending_value, status: r.row.status, updated_at: r.row.updated_at, updated_members: r.updated_members }, 200);
  });

  app.openapi(notificationsRoute, async (c) => {
    const denied = missingScope(c, ["profile.read"]);
    if (denied) return denied as never;
    const { memberId } = c.get("auth");
    const rows = await c.env.DB.prepare("SELECT id, kind, payload, created_at, read_at FROM notifications WHERE member_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50")
      .bind(memberId)
      .all<{ id: string; kind: string; payload: string | null; created_at: string; read_at: string | null }>();
    const list = await Promise.all((rows.results ?? []).map((r) => renderNotification(c.env.DB, memberId, r)));
    const unread = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE member_id = ? AND read_at IS NULL").bind(memberId).first<{ n: number }>();
    return c.json({ notifications: list, unread: unread?.n ?? 0 }, 200);
  });

  app.openapi(readAllRoute, async (c) => {
    const denied = missingScope(c, ["profile.read"]);
    if (denied) return denied as never;
    await c.env.DB.prepare("UPDATE notifications SET read_at = ? WHERE member_id = ? AND read_at IS NULL").bind(taipeiIso(deps.now()), c.get("auth").memberId).run();
    return c.json({ read: true as const }, 200);
  });

  app.openapi(readRoute, async (c) => {
    const denied = missingScope(c, ["profile.read"]);
    if (denied) return denied as never;
    const res = await c.env.DB.prepare("UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND member_id = ?")
      .bind(taipeiIso(deps.now()), c.req.valid("param").id, c.get("auth").memberId)
      .run();
    if (!res.meta.changes) return c.json(errorBody("not_found", "Not found", c.get("requestId")), 404);
    return c.json({ read: true as const }, 200);
  });
}

/** Member-facing text. Never names another system. */
async function renderNotification(
  db: D1Database,
  memberId: string,
  r: { id: string; kind: string; payload: string | null; created_at: string; read_at: string | null },
) {
  let payload: Record<string, string>;
  try {
    payload = r.payload ? (JSON.parse(r.payload) as Record<string, string>) : {};
  } catch {
    payload = {};
  }
  const label = payload.field_key ? (getAmwayField(payload.field_key)?.label ?? getFieldDefinition(payload.field_key)?.label ?? "資料") : "資料";
  let title = "通知";
  let body = "";
  let actions: string[] = [];
  switch (r.kind) {
    case "spouse.bound": {
      const b = await db.prepare("SELECT initiator_id, ended_at FROM spouse_bindings WHERE id = ?").bind(payload.binding_id ?? "").first<{ initiator_id: string; ended_at: string | null }>();
      const name = b ? await displayName(db, b.initiator_id) : null;
      title = "夫妻綁定";
      body = `${name ?? "一位會員"} 已將您綁定為夫妻，雙方將共用獎銜與會員編號。若非本人意願，可一鍵解除。`;
      actions = b && !b.ended_at ? ["unbind_spouse"] : [];
      break;
    }
    case "spouse.unbound":
      title = "夫妻綁定已解除";
      body = "您的夫妻綁定已解除。";
      break;
    case "amway.review.approved":
      title = "審核通過";
      body = payload.modified ? `您的「${label}」經審核者修改後已通過，請到個人資料確認內容。` : `您的「${label}」已審核通過。`;
      if (payload.couple) body += "夫妻二人同步生效。";
      break;
    case "amway.review.rejected":
      title = "審核未通過";
      body = `您的「${label}」未通過審核，已維持原本的資料。`;
      break;
    case "staff.review.requested":
      title = "新的審核申請";
      body = `有會員送出需要審核的「${label}」，請在本頁上方的「待審核」處理。`;
      actions = ["open_review_queue"];
      break;
    case "eco.uptime":
      if (payload.name === "用量保全") {
        // 不是網站，用語不同（ADR 0070）。
        title = payload.alert === "recovered" ? "用量保全已恢復" : "用量保全停了";
        body = payload.alert === "recovered" ? "用量保全已經恢復，繼續每 5 分鐘檢查 Cloudflare 的用量。" : "用量保全超過一小時沒有檢查，用量異常不會通知您，請找 Claude 處理。";
        break;
      }
      title = payload.alert === "recovered" ? "網站已恢復" : "網站打不開";
      body = `${String(payload.name ?? "網站")}${payload.alert === "recovered" ? " 已恢復正常。" : " 巡檢失敗（" + String(payload.note ?? "") + "），請盡快查看。"}`;
      break;
    case "eco.error_digest":
      title = "錯誤回報週報";
      {
        const list: unknown = payload.apps;
        body = `最近 7 天各 App 前台共回報 ${Number(payload.total ?? 0)} 次錯誤。` + (Array.isArray(list) ? (list as { name?: unknown; total?: unknown }[]).map((a) => `${String(a.name ?? "")} ${Number(a.total ?? 0)} 次`).join("、") : "");
      }
      break;
    case "policy.updated":
      title = "隱私權政策已更新";
      body = "我們更新了隱私權政策：您設定為「隱藏」的資料，仍可能被寰宇生態系內經登記的 App 為提供服務而使用，但不會對外公開，也不會提供給生態系以外的人。詳見頁尾的「隱私權政策」。";
      break;
    case "amway.rank.synced": {
      const o = payload.rank ? await db.prepare("SELECT label FROM amway_options WHERE field_key = 'rank' AND value = ?").bind(payload.rank).first<{ label: string }>() : null;
      title = "獎銜已與配偶同步";
      body = o ? `您的獎銜已與配偶同步為${o.label}。` : "您的獎銜已與配偶同步。";
      break;
    }
    case "amway.review.adjusted":
      title = "資料已調整";
      body = `管理人員已調整您的「${label}」。`;
      break;
  }
  void memberId;
  return { id: r.id, kind: r.kind, title, body, created_at: r.created_at, read: r.read_at !== null, actions };
}

async function displayName(db: D1Database, memberId: string): Promise<string | null> {
  const dn = await db.prepare("SELECT value FROM profile_field_values WHERE member_id = ? AND field_key = 'display_name'").bind(memberId).first<{ value: string }>();
  if (dn) {
    try {
      return JSON.parse(dn.value) as string;
    } catch {
      /* fall through */
    }
  }
  return (await getMember(db, memberId))?.display_name ?? null;
}
