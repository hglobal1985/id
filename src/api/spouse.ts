// /v1/me/spouse — spouse binding (integration instruction pack 4B).
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { AppBindings, Env } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { getMember } from "../db/identity";
import { firstShared, maxEntriesFor, readNumbers, resolveCandidate } from "../db/member-numbers";
import { SpouseAlreadyBound, bindSpouses, getActiveBinding, otherSide, unbindSpouse } from "../db/spouse";
import { mergeForSpouses } from "../profile/member-number";
import { hasScopes } from "../oidc/scopes";
import { missingScope } from "./auth";
import { approvedRankLabel, shareRankOnBind } from "../db/amway";
import { coupleForBinding } from "../db/couples";
import { notifyProfileChanged } from "../webhooks/notify";
import { auditStatement } from "../db/audit";

const security = [{ bearer: [] }];

/**
 * 會員自己綁定夫妻，2026-12-25 起先關閉（ADR 0071）：原本一方送出就成立，會直接拿到對方審核過的獎銜、還能改到對方的會員編號。
 * 在改成「雙方都同意才成立」之前，夫妻一律由超級管理員在「夫妻名單」登記。已經綁定的照常可以看、可以解除。
 */
const selfBindingOpen = (env: Env): boolean => env.SPOUSE_SELF_BINDING === "on";
const CLOSED = "夫妻綁定目前由管理員登記，請聯絡管理員";

const SpouseSchema = z
  .object({
    spouse: z
      .object({
        display_name: z.string().nullable(),
        avatar_url: z.string().nullable(),
        rank: z.string().nullable().openapi({ description: "The spouse's reviewed rank label (the same as mine with rank_mode shared), or null" }),
        rank_mode: z.enum(["shared", "separate"]).openapi({ description: "shared = 共用獎銜 (always the same rank); separate = 各自維持 (ADR 0057)" }),
        bound_at: z.string(),
        bound_by_me: z.boolean(),
      })
      .nullable(),
  })
  .openapi("Spouse");

const getRoute = createRoute({
  method: "get",
  path: "/v1/me/spouse",
  tags: ["spouse"],
  summary: "My spouse binding (scope profile.spouse.write or profile.read)",
  security,
  responses: { 200: { description: "Binding", content: json(SpouseSchema) }, 401: err("unauthenticated"), 403: err("forbidden") },
});
const postRoute = createRoute({
  method: "post",
  path: "/v1/me/spouse",
  tags: ["spouse"],
  summary: "Bind as spouses. Closed since 2026-12-25 (403 spouse_binding_closed): couples are registered by a super administrator until both sides can confirm.",
  security,
  description:
    "Closed since 2026-12-25 (ADR 0071): always answers 403 `spouse_binding_closed`; show error.message and offer no button. How it worked before: " +
    "Ask the member first (杜杜龍 2026-12-11, ADR 0057): 「夫妻共用一個獎銜」(rank_mode shared: from now on both always have the same rank; the higher one is taken now) or 「各自維持自己的獎銜」(separate: nothing changes; the couple shows each name with （獎銜）). Default shared (older Apps).",
  request: { body: { required: true, content: json(z.object({ candidate_id: z.string().max(64), rank_mode: z.enum(["shared", "separate"]).optional() })) } },
  responses: {
    200: { description: "Bound", content: json(SpouseSchema) },
    401: err("unauthenticated"),
    403: err("forbidden or spouse_binding_closed"),
    404: err("not_found (candidate unknown, expired, or no longer sharing a number)"),
    409: err("spouse_already_bound"),
  },
});
const patchRoute = createRoute({
  method: "patch",
  path: "/v1/me/spouse",
  tags: ["spouse"],
  summary: "Change 共用獎銜 / 各自維持 later (ADR 0057). separate → shared: both take the higher of the two ranks now (both Apps get member.profile_changed); closed since 2026-12-25 (403 spouse_binding_closed).",
  security,
  request: { body: { required: true, content: json(z.object({ rank_mode: z.enum(["shared", "separate"]) })) } },
  responses: { 200: { description: "Saved", content: json(SpouseSchema) }, 401: err("unauthenticated"), 403: err("forbidden or spouse_binding_closed"), 404: err("not_found (not bound)") },
});
const deleteRoute = createRoute({
  method: "delete",
  path: "/v1/me/spouse",
  tags: ["spouse"],
  summary: "Unbind. Rank stays; the member who started the binding gets a new random member number. Re-read the profile afterwards.",
  security,
  responses: { 200: { description: "Unbound", content: json(SpouseSchema) }, 401: err("unauthenticated"), 403: err("forbidden"), 404: err("not_found (not bound)") },
});

async function describe(db: D1Database, memberId: string): Promise<z.infer<typeof SpouseSchema>> {
  const b = await getActiveBinding(db, memberId);
  if (!b) return { spouse: null };
  const otherId = otherSide(b, memberId);
  const other = await getMember(db, otherId);
  const dn = await db.prepare("SELECT value FROM profile_field_values WHERE member_id = ? AND field_key = 'display_name'").bind(otherId).first<{ value: string }>();
  let name = other?.display_name ?? null;
  if (dn) {
    try {
      name = JSON.parse(dn.value) as string;
    } catch {
      /* keep */
    }
  }
  return { spouse: { display_name: name, avatar_url: other?.avatar_url ?? null, rank: await approvedRankLabel(db, otherId), rank_mode: b.rank_mode === "separate" ? "separate" : "shared", bound_at: b.created_at, bound_by_me: b.initiator_id === memberId } };
}

export function registerSpouseRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  app.openapi(getRoute, async (c) => {
    const scope = c.get("auth").scope;
    if (!hasScopes(scope, ["profile.spouse.write"]) && !hasScopes(scope, ["profile.read"])) {
      return c.json(errorBody("forbidden", "Insufficient scope", c.get("requestId"), { required_scopes: ["profile.spouse.write"] }), 403);
    }
    return c.json(await describe(c.env.DB, c.get("auth").memberId), 200);
  });

  app.openapi(postRoute, async (c) => {
    const denied = missingScope(c, ["profile.spouse.write"]);
    if (denied) return denied as never;
    if (!selfBindingOpen(c.env)) return c.json(errorBody("spouse_binding_closed", CLOSED, c.get("requestId")), 403);
    const { memberId, clientId } = c.get("auth");
    const db = c.env.DB;
    const now = deps.now();
    const body = c.req.valid("json");
    const rankMode = body.rank_mode ?? "shared";
    const otherId = await resolveCandidate(db, memberId, body.candidate_id, now);
    const other = otherId ? await getMember(db, otherId) : null;
    if (!otherId || !other || other.status !== "active") return c.json(errorBody("not_found", "Candidate not found", c.get("requestId")), 404);
    const mine = await readNumbers(db, memberId);
    const theirs = await readNumbers(db, otherId);
    const shared = firstShared(mine, theirs);
    if (!shared) return c.json(errorBody("not_found", "Candidate no longer shares a member number", c.get("requestId")), 404);
    if ((await getActiveBinding(db, memberId)) || (await getActiveBinding(db, otherId))) {
      return c.json(errorBody("spouse_already_bound", "已與其他會員綁定", c.get("requestId")), 409);
    }
    const max = await maxEntriesFor(db, [memberId, otherId]);
    let binding;
    try {
      binding = await bindSpouses(db, { initiatorId: memberId, partnerId: otherId, shared: mergeForSpouses(shared, mine, theirs, max), appId: clientId, requestId: c.get("requestId"), now, rankMode });
    } catch (e) {
      if (e instanceof SpouseAlreadyBound) return c.json(errorBody("spouse_already_bound", "已與其他會員綁定", c.get("requestId")), 409);
      throw e;
    }
    // 共用獎銜：從現在起兩人一樣（取較高的）；各自維持：不動（ADR 0057）。
    if (rankMode === "shared") await shareRankOnBind(db, memberId, otherId, now);
    // The couple joins the couple list (ADR 0054): 上手白金／上手鑽石 values naming either spouse become the couple's display.
    const couple = await coupleForBinding(db, binding, c.get("requestId"), now);
    for (const [m, fields] of couple?.changed ?? []) await notifyProfileChanged(c, deps, m, fields);
    return c.json(await describe(db, memberId), 200);
  });

  app.openapi(patchRoute, async (c) => {
    const denied = missingScope(c, ["profile.spouse.write"]);
    if (denied) return denied as never;
    const { memberId, clientId } = c.get("auth");
    const db = c.env.DB;
    const now = deps.now();
    const b = await getActiveBinding(db, memberId);
    if (!b) return c.json(errorBody("not_found", "Not bound", c.get("requestId")), 404);
    const mode = c.req.valid("json").rank_mode;
    const old = b.rank_mode === "separate" ? "separate" : "shared";
    // 各自維持 → 共用：一方按了就會拿到對方的獎銜，和綁定是同一個問題，一起先關閉。
    if (mode === "shared" && old !== "shared" && !selfBindingOpen(c.env)) return c.json(errorBody("spouse_binding_closed", CLOSED, c.get("requestId")), 403);
    if (mode !== old) {
      await db.batch([
        db.prepare("UPDATE spouse_bindings SET rank_mode = ? WHERE id = ?").bind(mode, b.id),
        db.prepare("UPDATE couples SET rank_mode = ?, a_rank = NULL, b_rank = NULL WHERE binding_id = ?").bind(mode, b.id),
        auditStatement(db, { actorType: "member", actorId: memberId, action: "spouse.rank_mode", targetType: "member", targetId: otherSide(b, memberId), result: "success", appId: clientId, requestId: c.get("requestId"), detail: { from: old, to: mode } }, now),
      ]);
      if (mode === "shared") {
        const other = otherSide(b, memberId);
        await shareRankOnBind(db, memberId, other, now);
        await db
          .prepare("UPDATE couples SET rank = (SELECT CASE WHEN json_valid(value) THEN json_extract(value, '$') END FROM amway_field_values WHERE member_id = ? AND field_key = 'rank') WHERE binding_id = ?")
          .bind(memberId, b.id)
          .run();
        for (const m of [memberId, other]) await notifyProfileChanged(c, deps, m, ["rank"]);
      } else {
        await db.prepare("UPDATE couples SET rank = NULL WHERE binding_id = ?").bind(b.id).run();
      }
    }
    return c.json(await describe(db, memberId), 200);
  });

  app.openapi(deleteRoute, async (c) => {
    const denied = missingScope(c, ["profile.spouse.write"]);
    if (denied) return denied as never;
    const { memberId, clientId } = c.get("auth");
    const db = c.env.DB;
    const binding = await getActiveBinding(db, memberId);
    if (!binding) return c.json(errorBody("not_found", "Not bound", c.get("requestId")), 404);
    const renumberedMember = await getMember(db, binding.initiator_id);
    await unbindSpouse(db, { memberId, binding, fallbackCountry: renumberedMember?.registration_country ?? "TW", appId: clientId, requestId: c.get("requestId"), now: deps.now() });
    return c.json({ spouse: null }, 200);
  });
}
