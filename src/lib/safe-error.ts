// 錯誤紀錄用的安全文字（杜杜龍 2026-12-23）：以前只記錯誤名稱（永遠是「Error」），查不出正式站為什麼回 500。
// 現在多記「遮掉個資後的訊息」與「是哪個函式丟出來的」。信箱、電話、會員編號、姓名、Token 一律不可以進紀錄（AGENTS.md 第 2 節）。

export const MAX_ERROR_TEXT = 120;

/**
 * 遮掉所有可能帶到會員資料的部分，再截到 120 個字。先遮再截，截斷才不會留下半個沒遮到的值。
 * 雙引號之後的內容全部拿掉（JSON 解析失敗時，JavaScript 會把原文抄進訊息），非英文字也整段拿掉（姓名），
 * 12 個字以上又含數字的字串（Token、編號、識別碼）與三位以上的數字一律換成記號。
 */
export function safeErrorText(message: unknown): string {
  if (typeof message !== "string") return "";
  return message
    .slice(0, 2000)
    .replace(/["“”`][\s\S]*$/, "«…»") // 第一個雙引號之後全部拿掉（原文裡可能還有引號，配對不可靠）
    .replace(/'[^']*'/g, "«…»")
    .replace(/'[\s\S]*$/, "«…»")
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(/\S+@\S+/g, "<email>")
    .replace(/[^\x20-\x7e«»…]+/g, " ")
    .replace(/[A-Za-z0-9_-]{12,}/g, (w) => (/\d/.test(w) || w.length > 40 ? "<id>" : w))
    .replace(/[A-Za-z]{0,3}\d[\d-]{2,}[A-Za-z0-9-]*/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ERROR_TEXT);
}

/** 丟出錯誤的前幾個函式名稱（只有程式裡的名字，沒有任何資料），看得出是哪一段程式。 */
export function errorFrames(stack: unknown, max = 4): string {
  if (typeof stack !== "string") return "";
  return [...stack.matchAll(/^\s+at (?:async )?([\w$.<>]+) \(/gm)]
    .slice(0, max)
    .map((m) => (m[1] as string).slice(0, 40))
    .join("<");
}

export function errorLog(e: unknown): { error: string; message: string; at: string } {
  if (!(e instanceof Error)) return { error: typeof e, message: "", at: "" };
  return { error: e.name, message: safeErrorText(e.message), at: errorFrames(e.stack) };
}
