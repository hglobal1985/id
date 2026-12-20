// 登入一次永久保留（杜杜龍 2026-12-20）：讓會員中心「記住這個瀏覽器」，App 網頁版的儲存空間被瀏覽器清掉時可以默默恢復登入。
//
// 以前只靠登入後整頁跳去 /auth/sso/adopt 記一次：那一步沒成功就永遠沒記到，記號（Cookie）也只有在「沒登入時問一次」才續期。
// 現在 App 網頁版（和會員中心同一個主網域，例如 learn.hglobal1985.com）呼叫 /v1/auth/* 時帶上 Cookie（fetch 的 credentials: "include"），
// 中央在登入、每次換 Token 時順手補記、續期；儲存空間被清掉時用 POST /v1/auth/sso/restore 直接拿回登入，不用整頁跳轉。
import type { Context } from "hono";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import type { AppEntry } from "../apps/registry";
import { adoptBrowser, liveSso, liveSsoById, logoutSso, startSso } from "../db/sso";
import { COOKIE_KEEP_SECONDS } from "../db/identity";
import { clearCookie, readCookie, writeCookie } from "../auth/cookies";
import { resolveIssuer } from "../oidc/config";

type C = Context<AppBindings>;
export const SSO_COOKIE = "hgid_sso";

/** 兩個網址是不是同一個主網域底下（id.hglobal1985.com 與 learn.hglobal1985.com）。只有這種情況瀏覽器才會帶 Cookie。 */
export function sameSite(origin: string, issuer: string): boolean {
  try {
    const a = new URL(origin);
    const b = new URL(issuer);
    const parent = b.hostname.split(".").slice(1).join(".");
    return a.protocol === "https:" && parent.includes(".") && (a.hostname === b.hostname || a.hostname.endsWith(`.${parent}`));
  } catch {
    return false;
  }
}

/** 這次呼叫是不是從這款 App 登記的網頁版、而且和會員中心同一個主網域來的（可以讀寫「記住瀏覽器」的 Cookie）。 */
export function trustedWebCall(c: C, a: AppEntry): boolean {
  const origin = c.req.header("origin");
  return !!origin && a.web_origins.includes(origin) && sameSite(origin, resolveIssuer(c.env, c.req.url));
}

/**
 * 讓會員中心記住這個瀏覽器目前登入的是這位會員（補記或續期）。任何錯誤都不影響登入本身。
 * 已經記住同一位：只把 Cookie 的保存時間重新延長。沒記到（或記的是別人）：用這個登入的共用登入紀錄記下來；
 * 那筆紀錄已經被另一個瀏覽器（例如同一支手機的 Safari 與主畫面 App）用掉時，另開一筆，互不干擾。
 */
export async function rememberBrowser(c: C, deps: Deps, a: AppEntry, session: { id: string; member_id: string }): Promise<void> {
  try {
    if (!trustedWebCall(c, a)) return;
    const db = c.env.DB;
    const now = deps.now();
    const cookie = readCookie(c, SSO_COOKIE);
    const live = await liveSso(db, cookie, "cookie", now);
    if (cookie && live && live.member_id === session.member_id) {
      writeCookie(c, SSO_COOKIE, cookie, COOKIE_KEEP_SECONDS);
      await db.prepare("UPDATE app_sessions SET sso_id = ? WHERE id = ? AND sso_id IS NULL").bind(live.id, session.id).run();
      return;
    }
    const row = await db.prepare("SELECT sso_id FROM app_sessions WHERE id = ? AND member_id = ? AND revoked_epoch IS NULL").bind(session.id, session.member_id).first<{ sso_id: string | null }>();
    if (!row) return;
    const own = row.sso_id ? await liveSsoById(db, row.sso_id, now) : null;
    const ssoId = own && !own.cookie_hash ? own.id : (await startSso(db, { memberId: session.member_id, sessionId: session.id, appId: a.app_id, previous: null, requestId: c.get("requestId") }, now)).split(".")[0];
    if (ssoId) writeCookie(c, SSO_COOKIE, await adoptBrowser(db, ssoId), COOKIE_KEEP_SECONDS);
  } catch {
    console.log(JSON.stringify({ job: "sso.remember_browser", error: true }));
  }
}

/** App 沒有送裝置名稱時，從瀏覽器自報的資訊判斷一個粗略的名稱（只有裝置種類與瀏覽器種類，方便日後查「為什麼又要登入」）。 */
export function deviceLabelOf(given: string | undefined, userAgent: string | undefined): string | null {
  const label = given?.replace(/\p{Cc}/gu, "").trim().slice(0, 80);
  if (label) return label;
  const ua = userAgent ?? "";
  if (!ua) return null;
  const device = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Macintosh|Windows|Linux|CrOS/.test(ua) ? "電腦" : "其他裝置";
  const where = /\bLine\//i.test(ua) ? "LINE 內建瀏覽器" : /FBAN|FBAV|FB_IAB/.test(ua) ? "Facebook 內建瀏覽器" : /Instagram/.test(ua) ? "Instagram 內建瀏覽器" : /MicroMessenger/.test(ua) ? "微信內建瀏覽器" : "瀏覽器";
  return `${device} ${where}（自動判斷）`;
}

/**
 * 會員自己按登出時：這個瀏覽器的「記住」也一起取消，之後不會被默默恢復登入（按了登出就是登出）。
 * 和整頁跳去 /auth/sso/logout 做的事一樣，App 不必另外跳轉。
 */
export async function forgetBrowser(c: C, deps: Deps, a: AppEntry | null, memberId: string): Promise<void> {
  try {
    if (!a || !trustedWebCall(c, a)) return;
    const live = await liveSso(c.env.DB, readCookie(c, SSO_COOKIE), "cookie", deps.now());
    clearCookie(c, SSO_COOKIE);
    if (live && live.member_id === memberId) await logoutSso(c.env.DB, live, a.app_id, c.get("requestId"), deps.now());
  } catch {
    console.log(JSON.stringify({ job: "sso.forget_browser", error: true }));
  }
}
