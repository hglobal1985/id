import type { Grant, Role } from "./admin/roles";
/** 用量保全（guard/，Worker hglobal-guard 的 Settings 入口）。會員中心只讀寫設定，不會問「能不能繼續」：登入不受暫停影響。 */
export interface GuardService {
  overview(): Promise<object>;
  health(): Promise<{ ready: boolean; checked_at: number }>;
  saveKey(input: { key: string; email: string }): Promise<string>;
  resume(app: string): Promise<boolean>;
  setCycleDay(day: number): Promise<void>;
}
/** Worker bindings. Secrets are set by the owner with `wrangler secret put`; never commit values. */
export interface Env {
  /** Central member database (D1). Bound per environment in wrangler.jsonc. */
  DB: D1Database;
  /** "staging" | "production" (plain var, not a secret). */
  ENVIRONMENT: string;
  /** OIDC issuer, e.g. https://id.hglobal1985.com (plain var). Required in production. */
  ISSUER?: string;
  /** Google OAuth client id for the H-Global1985 Google Cloud project (plain var). */
  GOOGLE_CLIENT_ID?: string;
  /** Secret: Google OAuth client secret. */
  GOOGLE_CLIENT_SECRET?: string;
  /** LINE 登入（ADR 0068）：LINE Login 頻道的 Channel ID 與 Channel secret。兩個都設定才開通。 */
  LINE_CHANNEL_ID?: string;
  LINE_CHANNEL_SECRET?: string;
  /** Apple 登入（ADR 0068）：Services ID、Team ID、Key ID 與 .p8 金鑰內容。四個都設定才開通。 */
  APPLE_SERVICES_ID?: string;
  APPLE_TEAM_ID?: string;
  APPLE_KEY_ID?: string;
  APPLE_PRIVATE_KEY?: string;
  /** Secret: private RSA JWK (JSON, with kid) used to sign ID and access tokens. */
  OIDC_SIGNING_JWK?: string;
  /** Secret (optional): previous private JWK, still published in JWKS during key rotation. */
  OIDC_SIGNING_JWK_PREVIOUS?: string;
  /** Secret (optional): signing key the App webhook secrets are derived from. Without it no webhook is sent (fail closed). */
  WEBHOOK_SIGNING_KEY?: string;
  /** R2 bucket for avatars and social icons (wrangler.jsonc `r2_buckets`). Absent in local tests: files then stay in D1. */
  FILES?: R2Bucket;
  /** Cloudflare Email Service 的寄信綁定（send_email）。沒綁定就不寄 Email（站內通知照常）。 */
  EMAIL?: { send(msg: { from: { email: string; name: string }; to: string; subject: string; text: string }): Promise<unknown> };
  EMAIL_FROM?: string;
  /** 用量保全的內部入口（只有正式站有；測試站沒有就顯示「沒有用量保全」）。 */
  GUARD?: GuardService;
  /** 會員自己綁定夫妻的開關：只有 "on" 才開放。正式站與測試站都沒有設定＝關閉（ADR 0071）；目前只有自動測試會打開。 */
  SPOUSE_SELF_BINDING?: string;
  /** Rate Limiting bindings (wrangler.jsonc `ratelimits`). */
  RL_READ?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  RL_WRITE?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  /** 登入類端點，照連線位址算的寬上限（ADR 0071）。 */
  RL_AUTH?: { limit(o: { key: string }): Promise<{ success: boolean }> };
}

export interface AuthContext {
  memberId: string;
  clientId: string;
  /** Set for tokens from App sign-in; absent for OIDC clients and the central site. */
  appId?: string;
  sessionId: string;
  scope: string;
  authTime: number;
}

export interface StaffContext {
  memberId: string;
  roles: Role[];
  /** Extra permissions given to this person on top of the positions' defaults. */
  grants: Grant[];
  authTime: number;
  /** 這個登入階段的 id，以及最後一次用 passkey 確認的時間（危險操作 10 分鐘內有效）。 */
  sessionId: string;
  stepupEpoch: number;
}

export type AppBindings = { Bindings: Env; Variables: { requestId: string; auth: AuthContext; staff: StaffContext; coldInstance: boolean } };
