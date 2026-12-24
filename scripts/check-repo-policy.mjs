// Repository policy checks (kept deliberately small and explicit).
import { existsSync, readFileSync, readdirSync } from "node:fs";

const problems = [];
const need = (cond, msg) => cond || problems.push(msg);

need(existsSync("AGENTS.md"), "AGENTS.md is missing");
need(existsSync(".github/workflows/ci.yml"), "CI workflow is missing");
need(existsSync(".github/workflows/deploy.yml"), "Deploy workflow is missing");
need(existsSync("openapi/hglobal-id.v1.json"), "openapi/hglobal-id.v1.json is missing");

for (const f of ["wrangler.jsonc", "guard/wrangler.jsonc"].filter((x) => existsSync(x))) {
  const w = readFileSync(f, "utf8");
  need(!/"account_id"|"CF_ACCOUNT_ID"/.test(w), `${f} must not contain the account id (public repo)`);
}

// 登入永久維持（杜杜龍 2026-12-15，ADR 0065）：部署不可以把會員登出。從 0064 起，任何 migration 都不可以刪除或作廢登入資料。
if (existsSync("migrations")) {
  const guarded = /\b(DELETE\s+FROM|UPDATE|DROP\s+TABLE(\s+IF\s+EXISTS)?)\s+(app_sessions|device_sso|login_sessions|oauth_refresh_tokens|member_passkeys)\b/i;
  for (const f of readdirSync("migrations").filter((x) => x.endsWith(".sql") && x >= "0064")) {
    const sql = readFileSync(`migrations/${f}`, "utf8").replace(/--.*$/gm, "");
    need(!guarded.test(sql), `migrations/${f} changes or removes sign-in data: a deploy must never sign members out (ADR 0065)`);
  }
}

if (problems.length) {
  for (const p of problems) console.error(`policy: ${p}`);
  process.exit(1);
}
console.log("policy: ok");
