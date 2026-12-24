// 後台「用量」頁（杜杜龍 2026-12-24，ADR 0070）：看整個 Cloudflare 帳號多花多少、貼用量金鑰、改帳單日、恢復暫停的背景工作。
// 資料都在獨立的保全（guard/，Worker hglobal-guard），這裡只檢查「是不是超級管理員」再轉過去。金鑰不寫日誌、不寫稽核內容。
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppBindings, GuardService } from "../env";
import type { Deps } from "../deps";
import { errorBody, json, err } from "../errors";
import { writeAudit } from "../db/audit";
import { contactEmails } from "../jobs/uptime";
import { reauth } from "./platform";

type C = Context<AppBindings>;
const Any = z.record(z.string(), z.unknown());
const security = [{ session: [] }];
const common = { 401: err("unauthenticated, passkey_required or passkey_setup_required"), 403: err("forbidden"), 503: err("not_configured") };

const getRoute = createRoute({ method: "get", path: "/v1/admin/usage", tags: ["admin"], summary: "Cloudflare usage of the whole account and what it costs beyond the plan (super admin only)", security, responses: { 200: { description: "Usage", content: json(Any) }, ...common } });
const keyRoute = createRoute({ method: "put", path: "/v1/admin/usage/key", tags: ["admin"], summary: "Try and store the usage key (Account Analytics: Read); needs a confirmation within 10 minutes. The key is never shown again.", security, request: { body: { required: true, content: json(z.object({ key: z.string().min(1).max(400) })) } }, responses: { 200: { description: "Saved", content: json(Any) }, ...common, 422: err("invalid_field") } });
const dayRoute = createRoute({ method: "put", path: "/v1/admin/usage/cycle-day", tags: ["admin"], summary: "Day of the month the Cloudflare bill starts", security, request: { body: { required: true, content: json(z.object({ day: z.number().int().min(1).max(31) })) } }, responses: { 200: { description: "Saved", content: json(Any) }, ...common } });
const resumeRoute = createRoute({ method: "post", path: "/v1/admin/usage/resume", tags: ["admin"], summary: "Let an App's paused background work go on", security, request: { body: { required: true, content: json(z.object({ app: z.string().max(32) })) } }, responses: { 200: { description: "Resumed", content: json(Any) }, ...common, 404: err("not_found") } });

/** 只有超級管理員；沒有接上保全的環境（測試站）回 503。 */
function guardOf(c: C): GuardService | Response {
  if (!c.get("staff").roles.includes("super_admin")) return c.json(errorBody("forbidden", "只有超級管理員可以使用", c.get("requestId")), 403);
  return c.env.GUARD ?? c.json(errorBody("not_configured", "這個環境沒有用量保全", c.get("requestId")), 503);
}

export function registerUsageRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  const audit = (c: C, action: string, detail?: Record<string, string | number>) =>
    writeAudit(c.env.DB, { actorType: "staff", actorId: c.get("staff").memberId, action, result: "success", requestId: c.get("requestId"), detail }, deps.now());

  app.openapi(getRoute, async (c) => {
    const g = guardOf(c);
    if (g instanceof Response) return g as never;
    return c.json({ ...(await g.overview()) }, 200);
  });

  app.openapi(keyRoute, async (c) => {
    const g = guardOf(c);
    if (g instanceof Response) return g as never;
    const re = await reauth(c, deps);
    if (re) return re as never;
    const [email] = await contactEmails(c.env.DB, [c.get("staff").memberId]);
    if (!email) return c.json(errorBody("invalid_field", "請先在會員資料填寫聯絡信箱，通知才知道要寄到哪裡", c.get("requestId")), 422) as never;
    const problem = await g.saveKey({ key: c.req.valid("json").key, email });
    if (problem) return c.json(errorBody("invalid_field", problem, c.get("requestId")), 422) as never;
    await audit(c, "usage.key.save");
    return c.json({ ...(await g.overview()) }, 200);
  });

  app.openapi(dayRoute, async (c) => {
    const g = guardOf(c);
    if (g instanceof Response) return g as never;
    const { day } = c.req.valid("json");
    await g.setCycleDay(day);
    await audit(c, "usage.cycle_day.save", { day });
    return c.json({ ...(await g.overview()) }, 200);
  });

  app.openapi(resumeRoute, async (c) => {
    const g = guardOf(c);
    if (g instanceof Response) return g as never;
    const { app: id } = c.req.valid("json");
    if (!(await g.resume(id))) return c.json(errorBody("not_found", "沒有這個 App", c.get("requestId")), 404) as never;
    await audit(c, "usage.resume", { app: id });
    return c.json({ ...(await g.overview()) }, 200);
  });
}
