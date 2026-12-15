// Member site pages: home, 基本資料 (/me), back office (/admin), 完整隱私說明, public profiles (/<member number>).
import type { Context } from "hono";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppBindings } from "../env";
import type { Deps } from "../deps";
import { SESSION_COOKIE, readCookie, writeCookie } from "../auth/cookies";
import { COOKIE_KEEP_SECONDS, findActiveSessionByToken, getMember } from "../db/identity";
import { isStaffMember } from "../db/staff";
import { readProfile } from "../db/profile";
import { getActiveBinding, otherSide } from "../db/spouse";
import { publicItems } from "../profile/public";
import { escapeHtml } from "./pages";
import { APPS_PATH, NOTIFICATIONS_PATH, SITE_CSP, sitePage, type NavUser, type SiteNav } from "./layout";
import { initialsOf, tileClass } from "./initials";
import { listApps } from "../db/apps";
import { PRIVACY_SECTIONS, PRIVACY_TITLE, PRIVACY_VERSION, type PrivacySection } from "./privacy";
import { POLICY_SECTIONS, POLICY_TITLE, POLICY_UPDATED } from "./privacy-policy";
import { serveAsset } from "./assets/registry";
import { chartHtml, lifeTitle } from "./chart";
import { lifeChartOf } from "../profile/astro";
import { AMWAY_FIELDS } from "../amway/fields";
import { approvedRankLabel, listOptions, readAmwayFields } from "../db/amway";
import { nameSize, rankBadge, titleSize } from "./nav-text";
import { readNumbers } from "../db/member-numbers";
import { formerOwners } from "../db/member-data";
import { publicId } from "../profile/member-number";
import { loadLayout } from "../db/layout";
import { amwayDefault, visibilityOf } from "../profile/visibility";
import { linkIcon, listLinks, listPlatforms, platformIcon } from "../db/social";
import { builtinIcon } from "../social/icons";
import { iconsPerRow } from "../social/rules";
import { heroBadges } from "../db/badges";
import { BLOCKS, BLOCK_PREFIX } from "../profile/layout";
import { fieldDefinitions } from "../profile/definitions";
import { blobBytes } from "../lib/blob";
import { avatarKey, loadFile } from "../lib/files";
import { badgeObject } from "../db/rank-badges";

type C = Context<AppBindings>;

function page(c: C, body: string, status: 200 | 403 | 404 = 200) {
  c.header("content-security-policy", SITE_CSP);
  c.header("cache-control", "no-store");
  return c.html(body, status);
}

// A page asks for the session more than once (the route, then the main menu): look it up once per request, not once per ask.
const sessionOfRequest = new WeakMap<object, ReturnType<typeof findActiveSessionByToken>>();
function currentSession(c: C, deps: Deps) {
  const t = readCookie(c, SESSION_COOKIE);
  if (!t) return Promise.resolve(null);
  let p = sessionOfRequest.get(c);
  if (!p) {
    p = findActiveSessionByToken(c.env.DB, t, deps.now()).then((s) => {
      // 每次打開會員中心就把登入 Cookie 重新延長（瀏覽器最多 400 天），等於永不過期（杜杜龍 2026-11-27）。
      if (s) writeCookie(c, SESSION_COOKIE, t, COOKIE_KEEP_SECONDS);
      return s;
    });
    sessionOfRequest.set(c, p);
  }
  return p;
}

/** Name and picture for the main menu. */
async function navUser(db: D1Database, memberId: string): Promise<NavUser> {
  const [member, dn, rank] = await Promise.all([
    getMember(db, memberId),
    db.prepare("SELECT value FROM profile_field_values WHERE member_id = ? AND field_key = 'display_name'").bind(memberId).first<{ value: string }>(),
    approvedRankLabel(db, memberId),
  ]);
  let name: string | null = null;
  if (dn) {
    try {
      const v = JSON.parse(dn.value) as unknown;
      if (typeof v === "string") name = v;
    } catch {
      /* fall back to the Google name */
    }
  }
  name = (name ?? member?.display_name ?? "").trim() || "會員";
  return { name, initials: initialsOf(name), avatar_url: member?.avatar_url ?? null, rank: rankBadge(rank) };
}

async function navFor(c: C, deps: Deps, path: string): Promise<SiteNav> {
  const s = await currentSession(c, deps);
  if (!s) return { signedIn: false, path };
  const [user, roles, unread] = await Promise.all([
    navUser(c.env.DB, s.member_id),
    isStaffMember(c.env.DB, s.member_id),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE member_id = ? AND read_at IS NULL").bind(s.member_id).first<{ n: number }>(),
  ]);
  return { signedIn: true, staff: roles, user, path, unread: unread?.n ?? 0 };
}

export function registerSiteRoutes(app: OpenAPIHono<AppBindings>, deps: Deps) {
  // Styles and scripts: versioned addresses kept by the browser for a year (see assets/registry.ts).
  app.get("/assets/:file{[a-z]+\\.(?:js|css)}", (c) => {
    const r = serveAsset(new URL(c.req.url).pathname, c.req.query("v"), c.req.header("if-none-match"));
    if (!r) return c.notFound();
    for (const [k, v] of Object.entries(r.headers)) c.header(k, v);
    return r.body === null ? c.body(null, 304) : c.body(r.body, 200);
  });

  // Social icons: a platform's icon (uploaded, else the built-in drawing) and a member's own icon for a custom link.
  // Always served as an image only (sandboxed), never as a page.
  const iconHeaders = (c: C, mime: string) => {
    c.header("content-type", mime);
    c.header("cache-control", "public, max-age=86400");
    c.header("x-content-type-options", "nosniff");
    c.header("content-security-policy", "default-src 'none'; sandbox");
  };
  app.get("/icons/social/platform/:key", async (c) => {
    const row = await platformIcon(c.env.DB, c.req.param("key"));
    if (row?.data && row.mime) {
      iconHeaders(c, row.mime);
      return c.body(blobBytes(row.data), 200);
    }
    const icon = builtinIcon(row?.builtin ?? null);
    iconHeaders(c, icon.mime);
    return c.body(icon.base64 ? Uint8Array.from(atob(icon.data), (ch) => ch.charCodeAt(0)) : icon.data, 200);
  });
  app.get("/icons/social/link/:id", async (c) => {
    const row = await linkIcon(c.env.DB, c.req.param("id"));
    if (!row) return c.body("Not found", 404);
    iconHeaders(c, row.mime);
    return c.body(blobBytes(row.data), 200);
  });

  app.get("/", async (c) => {
    if (await currentSession(c, deps)) return c.redirect("/my", 302);
    return page(c, sitePage({ title: "會員中心", nav: { signedIn: false }, noFooter: true, body: '<section class="card"><h1>會員中心</h1><p>登入後可以管理您的基本資料。</p><p><a class="button primary" href="/login">使用 Google 帳號登入</a></p></section>' }));
  });

  app.get("/logout", (c) => c.redirect("/oauth/logout", 302));

  // Rank badge pictures (ADR 0027, badge sets ADR 0048): public, no member data. /badges/<set>/<code>.png is the address the API
  // gives (it carries ?v=<version>, so it is cached for a year; a replaced picture gets a new version and with it a new address).
  // The old address /badges/<code>.png (before badge sets) shows the default set's picture and is cached for an hour only.
  // Served exactly as stored (the pictures are never recompressed), as an image only.
  const sendBadge = async (c: Context<AppBindings>, set: string | null, file: string) => {
    const o = await badgeObject(c.env.DB, c.env.FILES, set, file.slice(0, -4));
    if (!o) return c.body("Not found", 404);
    c.header("content-type", "image/png");
    c.header("cache-control", set ? "public, max-age=31536000, immutable" : "public, max-age=3600");
    c.header("access-control-allow-origin", "*");
    c.header("cross-origin-resource-policy", "cross-origin");
    c.header("x-content-type-options", "nosniff");
    c.header("content-security-policy", "default-src 'none'; sandbox");
    return c.body(await o.arrayBuffer(), 200);
  };
  app.get("/badges/:set{[A-Za-z0-9_]{1,40}}/:file{[A-Za-z0-9_]{1,40}\\.png}", (c) => sendBadge(c, c.req.param("set"), c.req.param("file")));
  app.get("/badges/:file{[A-Za-z0-9_]{1,40}\\.png}", (c) => sendBadge(c, null, c.req.param("file")));

  // Uploaded avatars (always public). Served as an image only, never as a page.
  app.get("/avatar/:id{[0-9a-f-]{36}}", async (c) => {
    const row = await c.env.DB.prepare("SELECT a.mime, a.data FROM member_avatars a JOIN members m ON m.id = a.member_id WHERE a.member_id = ? AND m.status = 'active'")
      .bind(c.req.param("id"))
      .first<{ mime: string; data: unknown }>();
    if (!row) return c.body("Not found", 404);
    const bytes = await loadFile(c.env.FILES, avatarKey(c.req.param("id")), row.data);
    if (!bytes) return c.body("Not found", 404);
    c.header("content-type", row.mime);
    c.header("cache-control", "public, max-age=3600");
    c.header("x-content-type-options", "nosniff");
    c.header("content-security-policy", "default-src 'none'; sandbox");
    return c.body(bytes, 200);
  });

  // /my/<id>: the owner's own page (menu, share, edit); /my/<id>/edit: editing. The plain /<id> is the clean public page.
  app.get("/my", async (c) => {
    const s = await currentSession(c, deps);
    if (!s) return c.redirect("/login?return_to=%2Fmy", 302);
    const first = (await readNumbers(c.env.DB, s.member_id))[0];
    return c.redirect(first ? `/my/${encodeURIComponent(publicId(first))}` : "/my/edit", 302);
  });

  const editPage = async (c: C) => {
    const s = await currentSession(c, deps);
    if (!s) return c.redirect(`/login?return_to=${encodeURIComponent(new URL(c.req.url).pathname)}`, 302);
    return page(c, sitePage({ title: "編輯基本資料", nav: await navFor(c, deps, "/my"), body: '<div id="app"><p class="help">載入中…</p></div>', script: ["/assets/common.js", "/assets/me.js"] }));
  };
  app.get("/my/edit", editPage);
  app.get("/my/:number{[A-Za-z0-9][A-Za-z0-9-]{0,24}}/edit", editPage);
  app.get("/my/:number{[A-Za-z0-9][A-Za-z0-9-]{0,24}}", (c) => profilePage(c, c.req.param("number").toUpperCase(), true));

  app.get(NOTIFICATIONS_PATH, async (c) => {
    const s = await currentSession(c, deps);
    if (!s) return c.redirect("/login?return_to=%2Fnotifications", 302);
    const nav = await navFor(c, deps, NOTIFICATIONS_PATH);
    return page(c, sitePage({ title: "站內通知", nav, body: `<div id="app"${nav.staff ? ' data-staff="1"' : ""}><p class="help">載入中…</p></div>`, script: ["/assets/common.js", "/assets/notifications.js"] }));
  });

  app.get("/admin", async (c) => {
    const s = await currentSession(c, deps);
    if (!s) return c.redirect("/login?return_to=%2Fadmin", 302);
    if (!(await isStaffMember(c.env.DB, s.member_id))) {
      return page(c, sitePage({ title: "後台", nav: await navFor(c, deps, "/admin"), body: '<section class="card"><h2>沒有權限</h2><p>此頁面只開放給管理人員。</p></section>' }), 403);
    }
    return page(c, sitePage({ title: "後台", admin: true, nav: await navFor(c, deps, "/admin"), body: '<div id="app"><p class="help">載入中…</p></div>', script: ["/assets/common.js", "/assets/admin.js"] }));
  });

  // H-Global1985 Apps: the 9-dot launcher leads here. Public (names and web addresses only); stopped Apps are hidden.
  app.get(APPS_PATH, async (c) => {
    const { apps } = await listApps(c.env.DB, deps.now());
    const rows = apps
      .filter((a) => a.status !== "killed")
      .map((a) => {
        const letter = escapeHtml([...a.name.trim()][0]?.toUpperCase() ?? "?");
        const icon = `<span class="lc-ico ${tileClass(a.app_id)}">${letter}</span>`;
        const text = `<span class="lc-text"><span class="lc-name">${escapeHtml(a.name)}</span></span>`;
        const web = a.web_origins[0];
        const paused = a.status === "paused";
        const main = !paused && web ? `<a class="lc-main" href="${escapeHtml(web)}" rel="noopener">${icon}${text}</a>` : `<span class="lc-main off">${icon}${text}</span>`;
        const links = paused ? '<span class="lc-note">暫停中</span>' : web ? `<a class="lc-chip" href="${escapeHtml(web)}" rel="noopener">網頁</a>` : "";
        return `<div class="lc-row">${main}${links ? `<div class="lc-links">${links}</div>` : ""}</div>`;
      })
      .join("");
    const nav = await navFor(c, deps, APPS_PATH);
    // 管理員後台 (staff only) comes first, then 個人設定, and 登出 last (only when someone is signed in).
    const admin = nav.signedIn && nav.staff
      ? `<div class="lc-row"><a class="lc-main" href="/admin"><span class="lc-ico out"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3z" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/></svg></span><span class="lc-text"><span class="lc-name">管理員後台</span></span></a></div>`
      : "";
    const settings = nav.signedIn
      ? `<div class="lc-row"><a class="lc-main" href="/my/edit"><span class="lc-ico out"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="3.6" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M4.5 20c.8-4 3.6-6 7.5-6s6.7 2 7.5 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></span><span class="lc-text"><span class="lc-name">個人設定</span></span></a></div>`
      : "";
    const out = nav.signedIn
      ? `<div class="lc-row"><a class="lc-main" href="/logout"><span class="lc-ico out"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 4H5v16h5M15 8l4 4-4 4M19 12H9" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="lc-text"><span class="lc-name">登出</span></span></a></div>`
      : "";
    const body = `<h1>Apps</h1><div class="card lc-list">${admin}${settings}${rows}${out}${!rows && !nav.signedIn ? '<p class="help">目前沒有可使用的 App。</p>' : ""}</div>`;
    return page(c, sitePage({ title: "Apps", nav, body }));
  });

  // Static legal text: escaped, then the {{amway}} token becomes a link to the Amway notice.
  const text = (t: string) => escapeHtml(t).replaceAll("{{amway}}", '<a href="#full">完整隱私說明</a>');
  const sections = (list: PrivacySection[]) =>
    list
      .map(
        (s) =>
          `<h2>${escapeHtml(s.heading)}</h2>` +
          (s.paragraphs ?? []).map((p) => `<p>${text(p)}</p>`).join("") +
          (s.items ? `<ul class="plain">${s.items.map((i) => `<li>${text(i)}</li>`).join("")}</ul>` : ""),
      )
      .join("");

  // One document: the general policy first, then the full Amway privacy notice (#full). One address only.
  app.get("/privacy", async (c) => {
    const nav = await navFor(c, deps, "/privacy");
    const body =
      `<article class="card"><h1>${escapeHtml(POLICY_TITLE)}</h1><p class="help">最後更新：${escapeHtml(POLICY_UPDATED)}</p>` +
      sections(POLICY_SECTIONS) +
      `<hr class="part"><h1 id="full">${escapeHtml(PRIVACY_TITLE)}</h1><p class="help">版本 ${escapeHtml(PRIVACY_VERSION)}</p>` +
      sections(PRIVACY_SECTIONS) +
      "</article>";
    c.header("content-security-policy", SITE_CSP);
    c.header("cache-control", "public, max-age=300");
    return c.html(sitePage({ title: POLICY_TITLE, nav, body }));
  });
  app.get("/privacy/amway", (c) => c.redirect("/privacy#full", 301));

  // Public profile: /<default member number>. Bound spouses share one URL; visitors switch between them.
  app.get("/:number{[A-Za-z0-9][A-Za-z0-9-]{0,24}}", (c) => profilePage(c, c.req.param("number").toUpperCase(), false));

  async function profilePage(c: C, number: string, owner: boolean) {
    const db = c.env.DB;
    // Speed: the page used to ask the database about fifteen things one after another; it now asks in three rounds
    // (who is this / who is looking → spouse and menu → everything shown on the page at once).
    const [r, viewer] = await Promise.all([
      db
        .prepare(
          `SELECT n.member_id FROM member_numbers n JOIN members m ON m.id = n.member_id
           WHERE n.position = 0 AND (n.country || n.number = ? OR n.number = ?) AND m.status = 'active' ORDER BY m.created_at, m.rowid LIMIT 5`,
        )
        .bind(number, number)
        .all<{ member_id: string }>(),
      currentSession(c, deps),
    ]);
    let ids = (r.results ?? []).map((x) => x.member_id);
    const base = owner ? "/my" : "";
    // 舊的公開網址代碼（會員改編號前的網址，杜杜龍 2026-12-07）：目前沒有人用這個代碼時，轉到以前那位會員現在的網址。
    if (!ids.length) {
      const former = await formerOwners(db, number);
      const now = former.length ? (await readNumbers(db, former[0] as string))[0] : undefined;
      if (now) return c.redirect(`${base}/${encodeURIComponent(publicId(now))}${new URL(c.req.url).search}`, 302);
    }
    if (owner && !viewer) return c.redirect(`/login?return_to=${encodeURIComponent(`/my/${number}`)}`, 302);
    const [b, nav] = await Promise.all([ids.length === 1 ? getActiveBinding(db, ids[0] as string) : null, owner ? navFor(c, deps, "/my") : undefined]);
    if (b) ids = [b.initiator_id, otherSide(b, b.initiator_id)];
    const gone = sitePage({ title: "找不到會員", bare: !owner, nav, body: '<section class="card"><h2>找不到此會員</h2><p>網址可能已經變更。</p></section>' });
    if (!ids.length || (owner && !ids.includes(viewer!.member_id))) return page(c, gone, 404);
    const EDU = [
      { label: "大學", school: "university", dept: "university_dept" },
      { label: "碩士", school: "grad_school", dept: "grad_dept" },
      { label: "博士", school: "phd_school", dept: "phd_dept" },
    ];
    const eduKeys = new Set(EDU.flatMap((l) => [l.school, l.dept]));
    const [numbers, options, layout, platformList, loaded] = await Promise.all([
      readNumbers(db, ids[0] as string),
      listOptions(db),
      loadLayout(db),
      listPlatforms(db),
      Promise.all(ids.map((id) => Promise.all([getMember(db, id), readProfile(db, id), readAmwayFields(db, id), listLinks(db, id), heroBadges(db, id, true)]))),
    ]);
    // One canonical address: country code + number (TW9475831). Older number-only addresses forward to it.
    const first = numbers[0];
    if (first && publicId(first) !== number) return c.redirect(`${base}/${encodeURIComponent(publicId(first))}${new URL(c.req.url).search}`, 302);
    const pick = Math.min(Math.max(Number(c.req.query("m") ?? 0) || 0, 0), ids.length - 1);
    const profiles = loaded.map(([m, { values, visibility }, rows, links, badges], i) => {
      const id = ids[i] as string;
      const items = publicItems(values, visibility, m?.display_name ?? null, layout);
      const pub = (k: string, dflt: "public" | "private" = "private") => visibilityOf(k, visibility.get(k), dflt) === "public";
      const str = (k: string) => (typeof values.get(k)?.value === "string" ? (values.get(k)?.value as string) : "");
      // Education: one line per level, shown when the school or the department is public.
      const edu = EDU.map((l) => ({ label: l.label, text: [pub(l.school) ? str(l.school) : "", pub(l.dept) ? str(l.dept) : ""].filter(Boolean).join("　") })).filter((l) => l.text);
      // Amway area: only when the member turned it on; reviewed values only when approved.
      const amway: { label: string; text: string }[] = [];
      if (m?.amway_enabled === 1) {
        for (const f of AMWAY_FIELDS.slice().sort((a, b) => (layout.get(a.key) ?? a.order) - (layout.get(b.key) ?? b.order))) {
          const row = rows.get(f.key);
          if (f.private_only || !pub(f.key, amwayDefault(f.key)) || !row || typeof row.value !== "string" || !(row.value_approved || row.status === "not_required")) continue;
          const label = f.type === "select" ? (options.get(f.key)?.find((o) => o.value === row.value)?.label ?? "") : f.type === "date" ? row.value.replace(/^(\d{4})-0?(\d{1,2})-0?(\d{1,2})$/, "$1年$2月$3日") : row.value;
          if (label) amway.push({ label: f.label, text: label });
        }
      }
      const birthday = str("birthday");
      const chart = birthday && pub("derived") ? lifeChartOf(birthday) : null;
      return { m, id, birthday: pub("birthday") ? birthday : null, indexable: m?.search_indexable === 1, items, edu, amway, chart, badges, links };
    });
    const nameOf = (p: (typeof profiles)[number]) => {
      const dn = p.items.find((i) => i.key === "display_name");
      return typeof dn?.value === "string" ? dn.value : "會員";
    };
    const tabs =
      profiles.length > 1
        ? `<div class="tabs">${profiles.map((p, i) => `<a href="${base}/${encodeURIComponent(number)}?m=${i}"${i === pick ? ' class="on"' : ""}>${escapeHtml(nameOf(p))}</a>`).join("")}</div>`
        : "";
    const p = profiles[pick] as (typeof profiles)[number];
    const avatar = p.m?.avatar_url ? `<img class="avatar lg" src="${escapeHtml(p.m.avatar_url)}" alt="">` : `<span class="avatar lg" aria-hidden="true">${escapeHtml(initialsOf(nameOf(p)))}</span>`;
    const value = (i: { type: string; value: string | string[] }) => {
      if (Array.isArray(i.value)) return `<div class="chips">${i.value.map((t) => `<span class="chip">${escapeHtml(t)}</span>`).join("")}</div>`;
      if (i.type === "url") return `<a href="${escapeHtml(i.value)}" rel="nofollow noopener noreferrer" target="_blank">${escapeHtml(i.value)}</a>`;
      return escapeHtml(i.value).replace(/\n/g, "<br>");
    };
    const motto = p.items.find((i) => i.key === "motto");
    const row = (label: string, html: string) => `<div class="row"><div class="row-head"><label>${escapeHtml(label)}</label></div><div class="value">${html}</div></div>`;
    // The rows follow the block order the super admin set; the Amway and 生命靈數 cards come after, in their own order.
    const place = (k: string) => layout.get(BLOCK_PREFIX + k) ?? (BLOCKS.find((b) => b.key === k)?.order ?? 99);
    const groupOf = new Map(fieldDefinitions().map((f) => [f.key, f.group]));
    const byGroup = (g: string) =>
      p.items
        .filter((i) => i.key !== "display_name" && i.key !== "motto" && !eduKeys.has(i.key) && groupOf.get(i.key) === g)
        .map((i) => row(i.label, value(i)))
        .join("");
    const rowBlocks: { block: string; html: string }[] = [
      { block: "basic", html: byGroup("basic") },
      { block: "education", html: p.edu.map((l) => row(l.label, escapeHtml(l.text))).join("") },
      { block: "contact", html: byGroup("contact") },
    ];
    // 生日 and 生命靈數 share one block (same as on the edit page).
    const rows = rowBlocks.sort((a, b) => place(a.block) - place(b.block)).map((b) => b.html).join("");
    const amwayRows = p.amway.map((a) => row(a.label, escapeHtml(a.text))).join("");
    // Social links: one icon per link under the name, centered, 5 per row (7 and smaller when there are more than two rows).
    const platforms = new Map(platformList.map((x) => [x.key, x]));
    const iconSrc = (l: (typeof p.links)[number]) => (l.own_icon ? `/icons/social/link/${l.id}` : `/icons/social/platform/${encodeURIComponent(l.platform_key)}?v=${platforms.get(l.platform_key)?.icon_version ?? 1}`);
    const socials = p.links.length
      ? `<div class="socials${iconsPerRow(p.links.length) === 7 ? " dense" : ""}">${p.links
          .map((l) => {
            const name = l.label || l.platform_name || "連結";
            return `<div class="soc"><a class="soc-link" href="${escapeHtml(l.url)}" target="_blank" rel="noopener noreferrer nofollow" title="${escapeHtml(name)}"><img class="soc-ico" src="${iconSrc(l)}" alt="${escapeHtml(name)}"></a><button type="button" class="soc-copy" data-url="${escapeHtml(l.url)}" title="點一下複製連結">${escapeHtml(name)}</button></div>`;
          })
          .join("")}</div>`
      : "";
    const share = `<button type="button" class="wide" id="share" data-label="分享公開頁" data-url="${escapeHtml(`${new URL(c.req.url).origin}/${encodeURIComponent(number)}`)}" data-title="${escapeHtml(nameOf(p))}｜會員中心"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="18" cy="5" r="2.6" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="6" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="18" cy="19" r="2.6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8.3 10.8l7.4-4.4M8.3 13.2l7.4 4.4" stroke="currentColor" stroke-width="2"/></svg>分享公開頁</button>`;
    const edit = `<a class="button btn-edit" href="/my/${encodeURIComponent(number)}/edit"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z M13.5 6.5l4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>編輯</a>`;
    const body =
      (owner ? `<div class="pagebar float">${share}${edit}<a class="button" href="/${encodeURIComponent(number)}">預覽</a></div>${tabs}` : tabs) +
      `<section class="card"><div class="hero">${avatar}<div class="hero-main"><div class="nameline"><h1 class="nm nm-${nameSize(nameOf(p))}">${escapeHtml(nameOf(p))}</h1>${p.badges.length ? `<span class="badges">${p.badges.map((b) => `<span class="rank k-${b.kind} rk${b.size}" title="${{ system: "系統", center: "中心", rank: "獎銜" }[b.kind]}：${escapeHtml(b.text)}">${escapeHtml(b.text)}</span>`).join("")}</span>` : ""}</div>${/^[A-Z]{2}0\d{6,9}$/i.test(number) ? "" : `<div class="sub"><span class="help">會員編號</span><span class="help">${escapeHtml(number)}</span></div>`}</div></div>` + socials +
      (motto && typeof motto.value === "string" ? `<p class="motto">${escapeHtml(motto.value)}</p>` : "") +
      `${rows || (amwayRows || p.chart || socials ? "" : '<p class="help">還沒有公開的資料。</p>')}</section>` +
      [
        { block: "amway", html: amwayRows ? `<section class="card"><h2>Amway</h2>${amwayRows}</section>` : "" },
        {
          // One block: 「xxx生命靈數 x年x月x日」, one line (a long title takes a smaller font) — the birthday row and the small 生命靈數 label are not repeated.
          block: "birthday",
          html: p.chart ? `<section class="card"><h2 class="life-title lt-${titleSize(lifeTitle(nameOf(p), p.birthday))}">${escapeHtml(lifeTitle(nameOf(p), p.birthday))}</h2>${chartHtml(p.chart, owner)}</section>` : "",
        },
      ]
        .sort((a, b) => place(a.block) - place(b.block))
        .map((b) => b.html)
        .join("");
    // The public page is clean (no menu, no footer, no share); search engines may list it only when every member shown agreed.
    const index = profiles.every((x) => x.indexable);
    return page(c, sitePage({ title: nameOf(p), nav, body, bare: !owner, index: !owner && index, script: owner ? ["/assets/share.js", "/assets/social.js"] : ["/assets/social.js"] }));
  }
}
