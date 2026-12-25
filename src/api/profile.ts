// /v1 profile APIs: field definitions, my profile, single-field write, visibility, avatar.
// Contract: integration instruction pack, sections 4A and 4C.
import { withCouples } from "../db/couples";
import { notifyProfileChanged } from "../webhooks/notify";
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { ErrorBodySchema, errorBody, json } from "../errors";
import { getMember } from "../db/identity";
import { AVATAR_MAX_BYTES, readProfile, removeAvatar, saveAvatarUpload, sniffImage, useGoogleAvatar, writeField, writeVisibility } from "../db/profile";
import { allTerms, canonicalTerms, recordTerms, suggestTerms } from "../db/vocab";
import { hasMemberSuggestions, uplineMemberNames } from "../db/upline-members";
import { POOLS, isPool, normTerm, poolOfField, resolvePool } from "../vocab/terms";
import { randomMotto } from "../profile/mottos";
import { AMWAY_KEYS } from "../amway/fields";
import { loadLayout } from "../db/layout";
import { isForcedPublic, visibilityOf } from "../profile/visibility";
import { heroBadges } from "../db/badges";
import { BLOCKS, BLOCK_PREFIX, applyOrder } from "../profile/layout";
import {
  AVATAR_DEFINITION,
  MEMBER_NUMBER_DEFINITION,
  memberNumberCountryOptions,
  DEFINITIONS_VERSION,
  FIELD_KEYS,
  GROUPS,
  INFO_BLOCKS,
  fieldDefinitions,
  getFieldDefinition,
  validateFieldValue,
  type Visibility,
} from "../profile/definitions";
import { lifeChartOf, zodiacSign } from "../profile/astro";
import { bearerAuth, missingScope } from "./auth";
import { ensureMemberNumber, numberStateOf, readNumbers } from "../db/member-numbers";
import { putMemberNumbers, putNumberUnknown } from "./member-number";
import { publicId } from "../profile/member-number";
import { resolveIssuer } from "../oidc/config";

type C = Context<AppBindings>;

const errors = {
  401: { description: "unauthenticated", content: { "application/json": { schema: ErrorBodySchema } } },
  403: { description: "forbidden (scope)", content: { "application/json": { schema: ErrorBodySchema } } },
};
const security = [{ bearer: [] }];

const MemberNumberEntrySchema = z.object({ country: z.string(), number: z.string() }).openapi("MemberNumberEntry");
const FieldValueSchema = z.union([z.string(), z.array(z.string()), z.array(MemberNumberEntrySchema), z.null()]).openapi("FieldValue");

const OptionSchema = z.object({ value: z.string(), label: z.string() });
const FieldDefinitionSchema = z
  .object({
    key: z.string(),
    group: z.string(),
    order: z.number().int(),
    label: z.string(),
    help: z.string().optional(),
    type: z.string().openapi({ description: "text | textarea | url | email | phone | date | select | tags. Unknown types: show 「請更新 app」." }),
    suggest: z.string().optional().openapi({ description: "Vocabulary for related words: GET /v1/vocab/suggestions?pool=<suggest>&q=<typed>. Free typing is always allowed." }),
    ui: z.string().optional().openapi({ description: "autocomplete: a type-to-search box over `options` (never a native select)." }),
    row: z.object({ key: z.string(), label: z.string(), optional_after: z.string().optional() }).optional().openapi({ description: "Fields with the same row.key share one line; a row with optional_after stays hidden until the member adds it (「新增碩士學歷」)." }),
    scope: z.string(),
    required: z.boolean(),
    read_only: z.boolean(),
    max_length: z.number().int().optional(),
    max_items: z.number().int().optional(),
    label_when_amway: z.string().optional(),
    help_when_amway: z.string().optional().openapi({ description: "member_number: note beside the field when 我是Amway會員 is on" }),
    help_when_not_amway: z.string().optional().openapi({ description: "member_number: note beside the field when 我是Amway會員 is off (the number is random and cannot be changed)" }),
    max_items_when_amway: z.number().int().optional(),
    item_max_length: z.number().int().optional(),
    options: z.array(OptionSchema).optional(),
    visible_when: z.null(),
    visibility: z.object({ configurable: z.boolean(), default: z.enum(["public", "private"]) }),
  })
  .openapi("FieldDefinition");

const DefinitionsSchema = z
  .object({
    version: z.string(),
    groups: z.array(z.object({ key: z.string(), label: z.string(), order: z.number().int() })),
    fields: z.array(FieldDefinitionSchema),
    blocks: z.array(z.object({ key: z.string(), label: z.string(), order: z.number().int() })).openapi({ description: "The big blocks of the page in the order the super admin set (avatar, amway, basic, education, contact, birthday = 生日與生命靈數); render the blocks in this order." }),
    info: z.array(z.object({ key: z.string(), group: z.string(), order: z.number().int(), label: z.string(), type: z.string(), collapsed: z.boolean() })),
    avatar: z.record(z.string(), z.unknown()),
  })
  .openapi("ProfileFieldDefinitions");

const ProfileFieldSchema = z.object({
  value: FieldValueSchema,
  visibility: z.enum(["public", "private"]),
  updated_at: z.string().nullable(),
  label: z.string().optional(),
  note: z.string().optional().openapi({ description: "member_number only: 隨機產生，不可修改 (Amway off) / 建議修改會員編號 (Amway on)" }),
  max_items: z.number().int().optional(),
  public_url: z.string().nullable().optional(),
  auto: z.boolean().optional().openapi({ description: "member_number only (2026-12-15): true = the number in use is a system number (a 非安麗會員, or a 安麗會員消費者 who ticked 不知道編號). Apps never show it and offer no input; it is only for addresses and internal codes." }),
  number_unknown: z.boolean().optional().openapi({ description: "member_number only (2026-12-15): the 安麗會員消費者 ticked 「不知道編號」. Set with PUT /v1/me/profile/fields/number_unknown {value: true|false}; only a 安麗會員消費者 may set true (else 422 not_consumer)." }),
  identity: z.enum(["business", "consumer", "non_amway"]).optional().openapi({ description: "member_number only (2026-12-15): business = 安麗事業經營者, consumer = 安麗會員消費者 (amway_newcomer true), non_amway = 非安麗會員." }),
  customized: z.boolean().optional().openapi({ description: "member_number only: true once the member typed and saved a number of their own (false = still the system's random number; Apps leave the box blank and require the member to fill it while 「非Amway會員」 is not ticked)" }),
});

const ProfileSchema = z
  .object({
    member_id: z.string(),
    fields: z.record(z.string(), ProfileFieldSchema),
    avatar: z.object({ url: z.string().nullable(), source: z.enum(["none", "google", "upload"]), always_public: z.literal(true) }),
    info: z.object({
      member_id: z.string(),
      registration_country: z.string(),
      google_email: z.string().nullable().openapi({ description: "The member's own Google sign-in e-mail; the edit page pre-fills the contact e-mail with it" }),
      account_status: z.string(),
      zodiac: z.string().nullable(),
      life_path_number: z.number().int().nullable(),
      talent_number: z.string().nullable().openapi({ description: "Talent numbers of the life number chart, joined with 、" }),
    }),
    derived: z.object({ visibility: z.enum(["public", "private"]) }).openapi({ description: "Visibility of the zodiac and life number chart (key `derived` in PUT /v1/me/profile/visibility)." }),
    badges: z.array(z.object({ kind: z.enum(["system", "center", "rank"]), text: z.string(), size: z.number().int() })).openapi({ description: "Boxes shown beside the name (training system, regional center, reviewed rank); only while 我是Amway會員 is on and only when filled." }),
    life_chart: z.record(z.string(), z.unknown()).nullable().openapi({ description: "Life number chart data (zodiac, birthday, talent and life numbers; rings per digit 1-9) when a birthday is set." }),
  })
  .openapi("Profile");

const definitionsRoute = createRoute({
  method: "get",
  path: "/v1/profile/field-definitions",
  tags: ["profile"],
  summary: "Profile field definitions in the order the super admin set (drives every app's profile page; cache up to 5 minutes)",
  security,
  responses: { 200: { description: "Definitions", content: json(DefinitionsSchema) }, ...errors },
});

const meRoute = createRoute({
  method: "get",
  path: "/v1/me/profile",
  tags: ["profile"],
  summary: "My profile (do not cache)",
  description:
    "Fields are keyed by the keys of GET /v1/profile/field-definitions. `fields.legal_name` (真實姓名, private by default) is for paid-course sign-up and payment reconciliation only: read it with the signed-in member's own token at that moment, never store it in the App, its logs or analytics.",
  security,
  responses: { 200: { description: "Profile", content: json(ProfileSchema) }, ...errors },
});

const putFieldRoute = createRoute({
  method: "put",
  path: "/v1/me/profile/fields/{field_key}",
  tags: ["profile"],
  summary: "Write one profile field (idempotent; null clears it). Scope depends on the field.",
  security,
  request: {
    params: z.object({ field_key: z.string().max(64) }),
    body: { required: true, content: json(z.object({ value: z.union([FieldValueSchema, z.boolean()]).openapi({ description: "A boolean only for field_key number_unknown (不知道編號, 2026-12-15)." }) })) },
  },
  responses: {
    200: { description: "Saved", content: json(z
            .object({
              field_key: z.string(),
              value: FieldValueSchema,
              updated_at: z.string().nullable(),
              public_url: z.string().optional().openapi({ description: "member_number only" }),
              duplicate_candidates: z
                .array(
                  z.object({
                    candidate_id: z.string().openapi({ description: "Opaque, valid 1 hour (was for POST /v1/me/spouse, closed since 2026-12-25)" }),
                    display_name: z.string().nullable(),
                    avatar_url: z.string().nullable(),
                    rank: z.string().nullable(),
                    matched: MemberNumberEntrySchema,
                  }),
                )
                .optional()
                .openapi({ description: "member_number only: other members with the same number. Tell the member; couples are registered by an administrator (no self-service binding since 2026-12-25)" }),
            })
            .openapi("ProfileFieldWrite")) },
    ...errors,
    404: { description: "not_found (unknown field_key)", content: json(ErrorBodySchema) },
    422: { description: "invalid_field", content: json(ErrorBodySchema) },
    429: { description: "rate_limited (member_number: 3 self-service changes per 24 hours; see Retry-After)", content: json(ErrorBodySchema) },
  },
});

const visibilityRoute = createRoute({
  method: "put",
  path: "/v1/me/profile/visibility",
  tags: ["profile"],
  summary: "Set public/private per field (partial update). The avatar is always public.",
  security,
  request: { body: { required: true, content: json(z.object({ fields: z.record(z.string(), z.enum(["public", "private"])) })) } },
  responses: {
    200: { description: "Saved", content: json(z.object({ fields: z.record(z.string(), z.enum(["public", "private"])) })) },
    ...errors,
    422: { description: "invalid_field", content: json(ErrorBodySchema) },
  },
});

const avatarUploadRoute = createRoute({
  method: "post",
  path: "/v1/me/profile/avatar",
  tags: ["profile"],
  summary: "Upload a square avatar: the raw image bytes as the request body (Content-Type image/jpeg, image/png or image/webp, at most 128 KB; resize to about 256 px first).",
  security,
  responses: { 200: { description: "Saved", content: json(z.object({ avatar: z.object({ url: z.string(), source: z.literal("upload") }) })) }, ...errors, 413: { description: "too_large", content: json(ErrorBodySchema) }, 422: { description: "invalid_field", content: json(ErrorBodySchema) } },
});
const avatarGoogleRoute = createRoute({
  method: "post",
  path: "/v1/me/profile/avatar/google",
  tags: ["profile"],
  summary: "Use my Google picture as avatar",
  security,
  responses: { 200: { description: "Saved", content: json(z.object({ avatar: z.object({ url: z.string(), source: z.literal("google") }) })) }, ...errors, 422: { description: "invalid_field (no Google picture)", content: json(ErrorBodySchema) } },
});
const vocabRoute = createRoute({
  method: "get",
  path: "/v1/vocab/suggestions",
  tags: ["profile"],
  summary: "Related words while typing: terms of the pool that contain any typed character (any order), best matches first. The regional center pool (education_center) returns its whole list for an empty q.",
  security,
  description:
    "Couples (ADR 0054): for the upline pools (upline_platinum, upline_diamond) the couple list joins in. `couple=force` (the field-definitions `couple_mode` of 上手白金 and 上手鑽石): a name of someone in a couple is offered as the couple's display (`王小明&李小美`) instead, never alone. `couple=optional` (會後會小組白金領導人, and the default when `couple` is left out): the single names and the couple displays are both offered. Couples whose names or display match the typed text are added too.",
  request: { query: z.object({ pool: z.string().max(40), q: z.string().max(60).default(""), couple: z.enum(["force", "optional"]).optional() }) },
  responses: { 200: { description: "Suggestions", content: json(z.object({ pool: z.string(), suggestions: z.array(z.string()), member_suggestions: z.array(z.string()).optional().openapi({ description: "Only for upline_platinum, upline_diamond and after_meeting_group: the names of registered members with an approved, public rank high enough (白金以上 / 鑽石以上); already included in `suggestions` (first)." }) })) }, ...errors, 422: { description: "invalid_field (unknown pool)", content: json(ErrorBodySchema) } },
});
const mottoRoute = createRoute({
  method: "get",
  path: "/v1/profile/suggestions/motto",
  tags: ["profile"],
  summary: "A random motto suggestion (fills the edit box; the member saves it explicitly)",
  security,
  request: { query: z.object({ current: z.string().max(200).optional() }) },
  responses: { 200: { description: "Suggestion", content: json(z.object({ motto: z.string() })) }, ...errors },
});
const lifeChartPreviewRoute = createRoute({
  method: "get",
  path: "/v1/profile/life-chart",
  tags: ["profile"],
  summary: "Life number chart for a birthday, for a live preview on the edit page (nothing is saved)",
  security,
  request: { query: z.object({ birthday: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }) },
  responses: { 200: { description: "Chart", content: json(z.object({ life_chart: z.record(z.string(), z.unknown()), zodiac: z.string() })) }, ...errors, 422: { description: "invalid_field", content: json(ErrorBodySchema) } },
});
const avatarDeleteRoute = createRoute({
  method: "delete",
  path: "/v1/me/profile/avatar",
  tags: ["profile"],
  summary: "Remove my avatar",
  security,
  responses: {
    200: { description: "Removed", content: json(z.object({ avatar: z.object({ url: z.null(), source: z.literal("none") }) })) },
    ...errors,
  },
});

function invalid(c: C, fieldKey: string, reason: string, message: string) {
  return c.json(errorBody("invalid_field", message, c.get("requestId"), { field_key: fieldKey, reason }), 422);
}

export function registerProfileRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  const auth = bearerAuth(deps);
  app.use("/v1/me/*", auth);
  app.use("/v1/profile/*", auth);
  // GET suggestions is for members; POST /v1/vocab/suggestions is a service call (service token, see api/platform.ts) with its own check.
  app.use("/v1/vocab/*", (c, next) => (c.req.method === "POST" ? next() : auth(c, next)));

  app.openapi(definitionsRoute, async (c) => {
    const denied = missingScope(c, ["profile.read"]);
    if (denied) return denied as never;
    const layout = await loadLayout(c.env.DB);
    // A pool-backed drop-down (行業類別) gets the live list from the back office 關聯詞 page.
    const defs = await Promise.all(
      fieldDefinitions().map(async (f) => (f.options_pool && isPool(f.options_pool) ? { ...f, options: (await allTerms(c.env.DB, f.options_pool, 500)).map((t) => ({ value: t, label: t })) } : f)),
    );
    c.header("cache-control", "private, max-age=60");
    return c.json(
      {
        version: DEFINITIONS_VERSION,
        groups: GROUPS,
        fields: [{ ...MEMBER_NUMBER_DEFINITION, order: layout.get("member_number") ?? MEMBER_NUMBER_DEFINITION.order, options: memberNumberCountryOptions() }, ...applyOrder(defs, layout)] as z.infer<typeof FieldDefinitionSchema>[],
        blocks: BLOCKS.map((b) => ({ ...b, order: layout.get(BLOCK_PREFIX + b.key) ?? b.order })),
        info: INFO_BLOCKS.map((b) => ({ ...b })),
        avatar: AVATAR_DEFINITION as unknown as Record<string, unknown>,
      },
      200,
    );
  });

  app.openapi(meRoute, async (c) => {
    const denied = missingScope(c, ["profile.read"]);
    if (denied) return denied as never;
    const { memberId } = c.get("auth");
    // One trip to the database for everything the page needs (they were asked one after another before).
    const [member, { values, visibility }, badges, storedNumbers] = await Promise.all([getMember(c.env.DB, memberId), readProfile(c.env.DB, memberId), heroBadges(c.env.DB, memberId), readNumbers(c.env.DB, memberId)]);
    if (!member) return c.json(errorBody("unauthenticated", "A valid access token is required", c.get("requestId")), 401) as never;
    const fields: Record<string, { value: string | string[] | null; visibility: Visibility; updated_at: string | null }> = {};
    for (const def of fieldDefinitions()) {
      const stored = values.get(def.key);
      let value = stored?.value ?? null;
      // Until the member sets a display name, show the name from sign-up.
      if (def.key === "display_name" && value === null) value = member.display_name;
      // A field with a default (介面語言 = 繁體中文) shows it until the member chooses something else; the default is not stored.
      if (value === null && def.default_value !== undefined) value = def.default_value;
      fields[def.key] = { value, visibility: visibilityOf(def.key, visibility.get(def.key), def.visibility.default), updated_at: stored?.updated_at ?? null };
    }
    // Only a member who has no number yet (first visit) needs one made.
    const numbers = storedNumbers.length ? storedNumbers : await ensureMemberNumber(c.env.DB, member.id, member.registration_country, deps.now(), c.get("requestId"));
    const amway = member.amway_enabled === 1;
    const issuer = resolveIssuer(c.env, c.req.url);
    // 會員編號新規則（杜杜龍 2026-12-15，ADR 0063）：本人輸入過才算有編號；非安麗會員與勾了「不知道編號」的消費者用系統自動編號（不顯示）。
    const numState = await numberStateOf(c.env.DB, member, numbers);
    const memberNumber = {
      value: numbers,
      visibility: "public" as const,
      updated_at: null,
      label: amway ? MEMBER_NUMBER_DEFINITION.label_when_amway : MEMBER_NUMBER_DEFINITION.label,
      // The "recommended to change" reminder is gone for good once the member has changed the number once.
      ...(amway ? (numState.own ? {} : { note: MEMBER_NUMBER_DEFINITION.help_when_amway }) : { note: MEMBER_NUMBER_DEFINITION.help_when_not_amway }),
      max_items: amway ? MEMBER_NUMBER_DEFINITION.max_items_when_amway : MEMBER_NUMBER_DEFINITION.max_items,
      public_url: numbers[0] && numState.usable ? `${issuer}/${encodeURIComponent(publicId(numbers[0]))}` : null,
      customized: numState.own,
      auto: numState.auto,
      number_unknown: numState.unknown,
      identity: numState.identity,
    };
    const birthday = typeof fields.birthday?.value === "string" ? fields.birthday.value : null;
    const chart = birthday ? lifeChartOf(birthday) : null;
    return c.json(
      {
        member_id: member.id,
        fields: { member_number: memberNumber, ...fields },
        avatar: { url: member.avatar_url, source: member.avatar_source, always_public: true as const },
        info: {
          member_id: member.id,
          registration_country: member.registration_country,
          google_email: member.google_email ?? null,
          account_status: member.status,
          zodiac: birthday ? zodiacSign(birthday) : null,
          life_path_number: chart?.life_number ?? null,
          talent_number: chart && chart.talent_numbers.length ? chart.talent_numbers.join("、") : null,
        },
        derived: { visibility: "public" as const },
        life_chart: chart as unknown as Record<string, unknown> | null,
        badges,
      },
      200,
    );
  });

  app.openapi(putFieldRoute, async (c) => {
    const { field_key } = c.req.valid("param");
    if (field_key === "member_number") return putMemberNumbers(c, deps) as never;
    if (field_key === "number_unknown") return putNumberUnknown(c, deps) as never;
    const def = getFieldDefinition(field_key);
    if (!def) return c.json(errorBody("not_found", "Unknown field", c.get("requestId"), { field_key }), 404);
    const denied = missingScope(c, [def.scope]);
    if (denied) return denied as never;
    const { value } = c.req.valid("json");
    const now = deps.now();
    const v = validateFieldValue(def, value, now);
    if (!v.ok) return invalid(c, field_key, v.reason, v.message);
    const { memberId, clientId } = c.get("auth");
    // Fields with a vocabulary: an existing spelling wins ("taipei university" is saved as "Taipei University"),
    // and what was typed is remembered as a related word for everyone.
    const pool = poolOfField(field_key);
    if (def.options_pool && isPool(def.options_pool) && typeof v.value === "string") {
      // A closed list: the choice must be on the current list (or be what the member already has, so a term the owner
      // removed later does not block saving the rest of the page). Typed text never joins the list.
      const terms = await allTerms(c.env.DB, def.options_pool, 1000);
      const hit = terms.find((t) => normTerm(t) === normTerm(v.value as string));
      if (hit) v.value = hit;
      else {
        const current = (await readProfile(c.env.DB, memberId)).values.get(field_key)?.value;
        if (current !== v.value) return invalid(c, field_key, "not_an_option", "請從清單中選擇");
      }
    } else if (pool && v.value !== null) {
      const list = Array.isArray(v.value) ? v.value : [v.value];
      const canon = await canonicalTerms(c.env.DB, pool, list);
      v.value = Array.isArray(v.value) ? [...new Set(canon)] : (canon[0] ?? v.value);
      await recordTerms(c.env.DB, pool, canon, now);
    }
    const r = await writeField(c.env.DB, field_key, v.value, { memberId, appId: clientId, requestId: c.get("requestId"), now });
    await notifyProfileChanged(c, deps, memberId, [field_key]);
    return c.json({ field_key, value: v.value, updated_at: r.updated_at }, 200);
  });

  app.openapi(visibilityRoute, async (c) => {
    const denied = missingScope(c, ["profile.visibility.write"]);
    if (denied) return denied as never;
    const { fields } = c.req.valid("json");
    const entries = Object.entries(fields);
    if (entries.length > FIELD_KEYS.length + AMWAY_KEYS.length + 1) return invalid(c, "fields", "too_many", "欄位數量過多");
    for (const [key] of entries) {
      if (key === "member_number") return invalid(c, key, "always_public", "會員編號永遠公開，無法隱藏");
      if (key === "avatar") return invalid(c, key, "always_public", "頭像永遠公開，無法隱藏");
      if (isForcedPublic(key)) return invalid(c, key, "always_public", "這個欄位一律公開，無法隱藏");
      if (!getFieldDefinition(key) && key !== "derived" && !AMWAY_KEYS.includes(key)) return invalid(c, key, "unknown_field", "沒有這個欄位");
    }
    const { memberId, clientId } = c.get("auth");
    await writeVisibility(c.env.DB, entries as [string, Visibility][], { memberId, appId: clientId, requestId: c.get("requestId"), now: deps.now() });
    return c.json({ fields: Object.fromEntries(entries) as Record<string, Visibility> }, 200);
  });

  app.openapi(avatarUploadRoute, async (c) => {
    const denied = missingScope(c, ["profile.avatar.write"]);
    if (denied) return denied as never;
    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > AVATAR_MAX_BYTES) return c.json(errorBody("too_large", "圖片太大（上限 128 KB），請先縮小。", c.get("requestId")), 413) as never;
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length > AVATAR_MAX_BYTES) return c.json(errorBody("too_large", "圖片太大（上限 128 KB），請先縮小。", c.get("requestId")), 413) as never;
    const mime = sniffImage(bytes);
    if (!mime) return invalid(c, "avatar", "not_an_image", "請上傳 JPEG、PNG 或 WebP 圖片") as never;
    const { memberId, clientId } = c.get("auth");
    const url = await saveAvatarUpload(c.env.DB, mime, bytes, resolveIssuer(c.env, c.req.url), { memberId, appId: clientId, requestId: c.get("requestId"), now: deps.now() }, c.env.FILES);
    await notifyProfileChanged(c, deps, memberId, ["avatar"]);
    return c.json({ avatar: { url, source: "upload" as const } }, 200);
  });
  app.openapi(avatarGoogleRoute, async (c) => {
    const denied = missingScope(c, ["profile.avatar.write"]);
    if (denied) return denied as never;
    const { memberId, clientId } = c.get("auth");
    const url = await useGoogleAvatar(c.env.DB, { memberId, appId: clientId, requestId: c.get("requestId"), now: deps.now() }, c.env.FILES);
    if (!url) return invalid(c, "avatar", "no_google_picture", "您的 Google 帳號沒有大頭貼") as never;
    await notifyProfileChanged(c, deps, memberId, ["avatar"]);
    return c.json({ avatar: { url, source: "google" as const } }, 200);
  });

  app.openapi(vocabRoute, async (c) => {
    const denied = missingScope(c, ["profile.read"]);
    if (denied) return denied as never;
    const { pool: asked, q, couple } = c.req.valid("query");
    // after_meeting_group (a former pool) still answers, with the 上手白金 words it now shares.
    const pool = resolvePool(asked);
    if (!pool) return invalid(c, "pool", "unknown_pool", `沒有這個詞庫（可用：${Object.keys(POOLS).join("、")}）`) as never;
    // The training system and regional center lists show in full when the query is empty (they feed the drop-downs); other vocabularies need a typed character.
    // 上手白金、上手鑽石、會後會小組 also list the names of qualifying registered members (see db/upline-members.ts), also for an empty query.
    // 「哪一位朋友介紹？」和上手白金一樣先列已註冊會員的名字（杜杜龍 2026-12-14）。
    const namePool = pool === "app_referral_friend" ? "upline_platinum" : pool;
    const names = hasMemberSuggestions(namePool) ? await uplineMemberNames(c.env.DB, namePool, q, c.get("auth").memberId) : [];
    const words = q.trim() ? await suggestTerms(c.env.DB, pool, q) : (pool === "education_center" || pool === "education_system") ? await allTerms(c.env.DB, pool, 100) : [];
    const have = new Set(names.map(normTerm));
    let suggestions = [...names, ...words.filter((w) => !have.has(normTerm(w)))];
    let members = names;
    // 夫妻名單（ADR 0054）：上手白金、上手鑽石的建議帶夫妻；force＝夫妻裡的人只顯示夫妻的 display，optional＝單人與夫妻都顯示。
    if (pool === "upline_platinum" || pool === "upline_diamond") {
      const mode = couple ?? "optional";
      suggestions = await withCouples(c.env.DB, suggestions, q, mode);
      if (mode === "force") members = await withCouples(c.env.DB, names, "", "force");
    }
    return c.json({ pool, suggestions, ...(hasMemberSuggestions(namePool) ? { member_suggestions: members } : {}) }, 200);
  });

  app.openapi(lifeChartPreviewRoute, (c) => {
    const denied = missingScope(c, ["profile.read"]);
    if (denied) return denied as never;
    const birthday = c.req.valid("query").birthday;
    const chart = lifeChartOf(birthday);
    const sign = zodiacSign(birthday);
    if (!chart || !sign) return invalid(c, "birthday", "invalid_date", "日期不正確") as never;
    return c.json({ life_chart: chart as unknown as Record<string, unknown>, zodiac: sign }, 200);
  });

  app.openapi(mottoRoute, (c) => {
    const denied = missingScope(c, ["profile.read"]);
    if (denied) return denied as never;
    return c.json({ motto: randomMotto(c.req.valid("query").current ?? null) }, 200);
  });

  app.openapi(avatarDeleteRoute, async (c) => {
    const denied = missingScope(c, ["profile.avatar.write"]);
    if (denied) return denied as never;
    const { memberId, clientId } = c.get("auth");
    await removeAvatar(c.env.DB, { memberId, appId: clientId, requestId: c.get("requestId"), now: deps.now() }, c.env.FILES);
    await notifyProfileChanged(c, deps, memberId, ["avatar"]);
    return c.json({ avatar: { url: null, source: "none" as const } }, 200);
  });
}
