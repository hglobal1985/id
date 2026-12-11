// 夫妻名字關聯詞（杜杜龍 2026-12-11，ADR 0056）：綁定夫妻時，名字欄位一打字就列出三種人——
//   1. 已註冊會員（中央）：帶 member_id、獎銜、中心、頭像，選了就連到會員帳號；
//   2. 非會員人名簿（中央 people，ADR 0058）：帶 person_id、獎銜、中心，選了就連到人名簿上的這個人（名字或其他寫法都比對）；
//   2b. 夫妻名單上還沒註冊、也不在人名簿的人（只有名字）；
//   3. 各 App 自己保存的未註冊人名（例如行動大學的未註冊上台者）：資料不存中央，中央用全體平台共用金鑰
//      當場呼叫該 App 登記的人名網址（app_people_sources），結果只在這次回應裡用，不保存、不寫日誌。
import { shortRank } from "../amway/rank-short";
import type { Env } from "../env";
import { taipeiIso } from "../lib/time";
import { auditStatement } from "./audit";
import { bridgeVersion } from "./webhooks";
import { deriveBridgeSecret } from "../webhooks/events";
import { memberBriefs } from "./member-bulk";
import { listApps } from "./apps";
import { cleanName, NAME_MAX } from "./couples";
import { normTerm } from "../vocab/terms";
import { likeEscape } from "../lib/paging";

/** 每個來源最多幾筆；App 回應的等待上限（逾時就略過那款 App，不影響其他結果）。 */
export const PEOPLE_PER_SOURCE = 10;
export const PEOPLE_TIMEOUT_MS = 2500;

export interface PersonSuggestion {
  name: string;
  /** 已註冊會員才有。 */
  member_id: string | null;
  /** 非會員人名簿上的人才有（ADR 0058）。 */
  person_id: string | null;
  /** member＝已註冊會員；guest＝還沒註冊（只有名字）。 */
  kind: "member" | "guest";
  /** central＝中央（會員或夫妻名單），否則是提供這個名字的 App 的 app_id。 */
  source: string;
  /** 畫面上的小標籤：「會員」「夫妻名單」「行動大學」…。 */
  source_label: string;
  rank_label: string | null;
  /** rank_label 的顯示用簡稱（GAR／EDC／F.）。 */
  rank_label_short: string | null;
  center: string | null;
  avatar_url: string | null;
  /** App 給的補充說明（例如「上台者」），最多 30 字。 */
  note: string | null;
  /** 這個人已經在某對夫妻裡：不能再綁（畫面請標示「已和○○綁定」）。 */
  couple: { couple_id: string; display: string } | null;
}

export interface PeopleSource {
  app_id: string;
  url: string;
  updated_at: string;
}

export async function getPeopleSource(db: D1Database, appId: string): Promise<PeopleSource | null> {
  return db.prepare("SELECT app_id, url, updated_at FROM app_people_sources WHERE app_id = ?").bind(appId).first<PeopleSource>();
}

export async function setPeopleSource(db: D1Database, appId: string, url: string | null, by: string, requestId: string, now: Date): Promise<void> {
  const ts = taipeiIso(now);
  await db.batch([
    url === null
      ? db.prepare("DELETE FROM app_people_sources WHERE app_id = ?").bind(appId)
      : db
          .prepare("INSERT INTO app_people_sources (app_id, url, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (app_id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at, updated_by = excluded.updated_by")
          .bind(appId, url, ts, by),
    auditStatement(db, { actorType: "staff", actorId: by, action: "app.people_source.set", targetType: "app", targetId: appId, appId, result: "success", requestId, detail: { removed: url === null } }, now),
  ]);
}

/** 一款 App 對人名網址的回答：{items: [{name, note?}]}。不合格的項目略過。 */
export function parsePeople(body: unknown): { name: string; note: string | null }[] {
  const items = (body as { items?: unknown })?.items;
  if (!Array.isArray(items)) return [];
  const out: { name: string; note: string | null }[] = [];
  for (const x of items) {
    const raw = (x as { name?: unknown })?.name;
    if (typeof raw !== "string") continue;
    const name = cleanName(raw);
    if (!name || [...name].length > NAME_MAX) continue;
    const n = (x as { note?: unknown })?.note;
    out.push({ name, note: typeof n === "string" && n.trim() ? [...n.trim()].slice(0, 30).join("") : null });
    if (out.length >= PEOPLE_PER_SOURCE) break;
  }
  return out;
}

/** 問一款 App：GET <url>?q=<q>&limit=10，Authorization: Bearer <全體平台共用金鑰>。失敗、逾時、格式不對都當作沒有。 */
export async function askApp(url: string, secret: string, q: string, fetcher: typeof fetch = fetch): Promise<{ ok: boolean; people: { name: string; note: string | null }[]; error?: string }> {
  const u = new URL(url);
  u.searchParams.set("q", q);
  u.searchParams.set("limit", String(PEOPLE_PER_SOURCE));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PEOPLE_TIMEOUT_MS);
  try {
    const r = await fetcher(u.toString(), { headers: { authorization: `Bearer ${secret}`, accept: "application/json" }, signal: ctrl.signal, redirect: "manual" });
    if (!r.ok) return { ok: false, people: [], error: `HTTP ${r.status}` };
    return { ok: true, people: parsePeople(await r.json().catch(() => null)) };
  } catch (e) {
    return { ok: false, people: [], error: ctrl.signal.aborted ? "timeout" : e instanceof Error ? e.name : "error" };
  } finally {
    clearTimeout(timer);
  }
}

async function coupleOfKeys(db: D1Database, keys: string[]): Promise<Map<string, { couple_id: string; display: string }>> {
  const out = new Map<string, { couple_id: string; display: string }>();
  if (!keys.length) return out;
  const r = await db
    .prepare(`SELECT k.key AS key, c.id AS id, c.display AS display FROM couple_keys k JOIN couples c ON c.id = k.couple_id WHERE k.kind IN ('member', 'name') AND k.key IN (${keys.map(() => "?").join(",")})`)
    .bind(...keys)
    .all<{ key: string; id: string; display: string }>();
  for (const x of r.results ?? []) out.set(x.key, { couple_id: x.id, display: x.display });
  return out;
}

const text = (v: unknown) => (typeof v === "string" ? v : v && typeof v === "object" && "option" in v ? String((v as { option: string }).option) : null);

/**
 * 夫妻名字關聯詞。`q` 空白時只回夫妻名單外的最新會員（方便點開就看到）；有打字時依名字比對。
 * 順序：已註冊會員 → 夫妻名單上的未註冊者 → 各 App 的未註冊人名；同一個名字（忽略空白、全半形、大小寫）
 * 在未註冊者之間只列一次（中央的優先）。已在夫妻裡的人照樣列出，但帶 couple 讓畫面標示。
 */
export async function suggestPeople(db: D1Database, env: Env, q: string, now: Date, fetcher: typeof fetch = fetch): Promise<PersonSuggestion[]> {
  const needle = cleanName(q).slice(0, 60);
  const secret = env.WEBHOOK_SIGNING_KEY ? await deriveBridgeSecret(env.WEBHOOK_SIGNING_KEY, await bridgeVersion(db)) : null;
  const [memberIds, guests, sources, apps, registry] = await Promise.all([
    // 會員依顯示名稱或本名（全名）比對（杜杜龍 2026-12-11：關聯詞顯示全名，不是暱稱）。
    db
      .prepare(
        `SELECT m.id AS id FROM members m WHERE m.status = 'active'${needle ? ` AND (m.display_name LIKE ?1 ESCAPE '\\' OR EXISTS (SELECT 1 FROM profile_field_values v WHERE v.member_id = m.id AND v.field_key IN ('display_name', 'legal_name') AND v.value LIKE ?1 ESCAPE '\\'))` : ""} ORDER BY m.created_at DESC, m.id LIMIT ${PEOPLE_PER_SOURCE}`,
      )
      .bind(...(needle ? [`%${likeEscape(needle)}%`] : []))
      .all<{ id: string }>()
      .then((x) => ({ ids: (x.results ?? []).map((y) => y.id) })),
    db
      .prepare(
        `SELECT name FROM (SELECT a_name AS name FROM couples WHERE a_member_id IS NULL UNION ALL SELECT b_name AS name FROM couples WHERE b_member_id IS NULL)
         ${needle ? "WHERE name LIKE ? ESCAPE '\\'" : ""} ORDER BY name LIMIT ?`,
      )
      .bind(...(needle ? [`%${likeEscape(needle)}%`] : []), PEOPLE_PER_SOURCE)
      .all<{ name: string }>(),
    secret ? db.prepare("SELECT app_id, url, updated_at FROM app_people_sources ORDER BY app_id").all<PeopleSource>() : Promise.resolve(null),
    listApps(db, now),
    // 非會員人名簿：名字、本名、其他寫法都比對。
    db
      .prepare(
        `SELECT p.id AS id, p.display_name AS name, p.rank AS rank, p.education_center AS center, p.aliases AS aliases FROM people p WHERE p.merged_into IS NULL${needle ? " AND (p.display_name LIKE ?1 ESCAPE '\\' OR p.legal_name LIKE ?1 ESCAPE '\\' OR p.aliases LIKE ?1 ESCAPE '\\')" : ""} ORDER BY p.updated_at DESC, p.id LIMIT ${PEOPLE_PER_SOURCE}`,
      )
      .bind(...(needle ? [`%${likeEscape(needle)}%`] : []))
      .all<{ id: string; name: string; rank: string | null; center: string | null; aliases: string }>(),
  ]);
  const appName = new Map(apps.apps.map((a) => [a.app_id, a.name]));
  const asked = await Promise.all((sources?.results ?? []).map(async (s) => ({ s, r: await askApp(s.url, secret!, needle, fetcher) })));

  const ids = memberIds.ids;
  const [briefs, ladder, legals] = await Promise.all([
    memberBriefs(db, ids),
    db.prepare("SELECT value, label FROM amway_options WHERE field_key = 'rank'").all<{ value: string; label: string }>(),
    ids.length ? db.prepare(`SELECT member_id, value FROM profile_field_values WHERE field_key = 'legal_name' AND member_id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<{ member_id: string; value: string }>() : Promise.resolve({ results: [] as { member_id: string; value: string }[] }),
  ]);
  const legal = new Map<string, string>();
  for (const x of legals.results ?? []) {
    try {
      const v = JSON.parse(x.value) as unknown;
      if (typeof v === "string" && v.trim()) legal.set(x.member_id, cleanName(v));
    } catch {
      /* skip */
    }
  }
  const rankLabel = new Map((ladder.results ?? []).map((r) => [r.value, r.label]));
  const out: PersonSuggestion[] = [];
  for (const id of ids) {
    const b = briefs.get(id);
    if (!b?.member || b.member.status !== "active") continue;
    const rank = text(b.amway.get("rank")?.value ?? null);
    out.push({
      // 全名（本名）優先；沒填本名才用顯示名稱。暱稱和全名不同時放在 note。
      name: legal.get(id) ?? b.display_name ?? "會員",
      member_id: id,
      person_id: null,
      kind: "member",
      source: "central",
      source_label: "會員",
      rank_label: rank ? (rankLabel.get(rank) ?? rank) : null,
      rank_label_short: shortRank(rank ? (rankLabel.get(rank) ?? rank) : null),
      center: text(b.amway.get("education_center")?.value ?? null),
      avatar_url: b.member.avatar_url ?? null,
      note: legal.has(id) && b.display_name && cleanName(b.display_name) !== legal.get(id) ? [...`暱稱 ${b.display_name}`].slice(0, 30).join("") : null,
      couple: null,
    });
  }
  const seen = new Set<string>();
  // 人名簿上的人先列，他的名字與其他寫法都不再重複出現在後面的來源。
  for (const p of registry.results ?? []) {
    let aliases: string[] = [];
    try {
      const a = JSON.parse(p.aliases || "[]") as unknown;
      if (Array.isArray(a)) aliases = a.filter((x): x is string => typeof x === "string");
    } catch {
      /* none */
    }
    for (const n of [p.name, ...aliases]) seen.add(normTerm(n));
    out.push({
      name: p.name,
      member_id: null,
      person_id: p.id,
      kind: "guest",
      source: "central",
      source_label: "人名簿",
      rank_label: p.rank ? (rankLabel.get(p.rank) ?? p.rank) : null,
      rank_label_short: shortRank(p.rank ? (rankLabel.get(p.rank) ?? p.rank) : null),
      center: p.center,
      avatar_url: null,
      note: aliases.length ? [...`也寫作 ${aliases.join("、")}`].slice(0, 30).join("") : null,
      couple: null,
    });
  }
  const guest = (name: string, source: string, label: string, note: string | null) => {
    const k = normTerm(name);
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push({ name, member_id: null, person_id: null, kind: "guest", source, source_label: label, rank_label: null, rank_label_short: null, center: null, avatar_url: null, note, couple: null });
  };
  for (const g of guests.results ?? []) guest(g.name, "central", "夫妻名單", null);
  for (const { s, r } of asked) for (const p of r.people) guest(p.name, s.app_id, appName.get(s.app_id) ?? s.app_id, p.note);

  const keyOf = (p: PersonSuggestion) => (p.member_id ? "m:" + p.member_id : "n:" + normTerm(p.name));
  // 人名簿上的人連在哪一對夫妻（couple_keys 只有名字鍵；連結記在 couples.a_person_id／b_person_id）。
  const pids = out.filter((p) => p.person_id).map((p) => p.person_id!);
  const byPerson = new Map<string, { couple_id: string; display: string }>();
  if (pids.length) {
    const r = await db
      .prepare(`SELECT id, display, a_person_id, b_person_id FROM couples WHERE a_person_id IN (${pids.map(() => "?").join(",")}) OR b_person_id IN (${pids.map(() => "?").join(",")})`)
      .bind(...pids, ...pids)
      .all<{ id: string; display: string; a_person_id: string | null; b_person_id: string | null }>();
    for (const x of r.results ?? []) for (const pid of [x.a_person_id, x.b_person_id]) if (pid) byPerson.set(pid, { couple_id: x.id, display: x.display });
  }
  const couples = await coupleOfKeys(db, [...new Set(out.map(keyOf))]);
  for (const p of out) p.couple = (p.person_id ? byPerson.get(p.person_id) : undefined) ?? couples.get(keyOf(p)) ?? null;
  return out;
}
