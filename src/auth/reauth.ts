// The short-lived token POST /v1/auth/reauth hands out (ADR 0037). Since 2026-11-28 nothing checks it any more: second sign-ins
// were removed everywhere and deleting an account only asks the member to type ok. The route stays so that App versions released
// before that date keep working; the token is bound to the member, the App and the App session and has its own `typ`, so it can
// never be used as an access token.
import type { Env } from "../env";
import { randomToken } from "../lib/crypto";
import { signJwt } from "../lib/jwt";
import { epochSeconds } from "../lib/time";
import { REAUTH_MAX_AGE } from "../admin/roles";
import { getSigningKeys } from "../oidc/config";

export const REAUTH_TYP = "reauth+jwt";
export const REAUTH_PURPOSE = "delete_account";
export const REAUTH_TTL = REAUTH_MAX_AGE;

export interface ReauthSubject {
  memberId: string;
  appId: string;
  sessionId: string;
}

export async function signReauthToken(env: Env, issuer: string, who: ReauthSubject, now: Date): Promise<string> {
  const iat = epochSeconds(now);
  const { current } = await getSigningKeys(env);
  return signJwt({ iss: issuer, aud: issuer, sub: who.memberId, app_id: who.appId, sid: who.sessionId, purpose: REAUTH_PURPOSE, iat, exp: iat + REAUTH_TTL, jti: randomToken(16) }, current, REAUTH_TYP);
}

