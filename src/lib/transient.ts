// 暫時性錯誤（杜杜龍 2026-12-23，ADR 0069）：「現在連不上、不知道」和「沒有權限」要讓 App 分得出來。
// 屬於這一類的錯誤回 503＋Retry-After（app.ts 的 onError），其餘沒料到的錯誤仍回 500。

/** 需要的資料現在讀不到（例如 App 登記表讀取失敗，又沒有可以先用的舊資料）。 */
export class UnavailableError extends Error {
  override name = "UnavailableError";
}

/** App 收到 503 後，建議隔幾秒再問一次。 */
export const RETRY_AFTER_SECONDS = 2;

// Cloudflare D1 文件列為「可以重試」的錯誤，加上請求之間互相影響時執行環境丟出的錯誤。
// 只列看得懂的；SQL 寫錯、違反唯一限制這類錯誤重試也不會好，不可以放進來。
const TRANSIENT = [
  /network connection (was )?lost/i,
  /caused object to be reset/i,
  /reset because its code was updated/i,
  /D1 DB is overloaded/i,
  /replica disconnected from primary/i,
  /cannot resolve D1 DB due to transient issue/i,
  /on behalf of a different request/i,
  /promise will never complete/i,
  /created by a request that has since ended/i, // 2026-12-23 本機重現時看到的原文
];

export function isTransient(e: unknown): boolean {
  for (let x: unknown = e, depth = 0; x instanceof Error && depth < 4; x = x.cause, depth++) {
    const m = x.message;
    if (x instanceof UnavailableError || TRANSIENT.some((re) => re.test(m))) return true;
  }
  return false;
}
