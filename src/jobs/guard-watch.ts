// 看著用量保全（杜杜龍 2026-12-24，ADR 0070）：它超過一小時沒檢查就通知超級管理員，恢復了再說一次。
// 狀態放在巡檢的同一張表（eco_uptime_state），後台「系統功能」的網站狀態也看得到。
import { epochSeconds, taipeiIso } from "../lib/time";
import type { GuardService } from "../env";
import type { Mailer } from "./mail";
import { notifyAdmins } from "./uptime";

export const GUARD_STATE_KEY = "worker:hglobal-guard";
const NAME = "用量保全";
/** 超過這麼久沒檢查就通知。 */
export const GUARD_SILENT_SECONDS = 3600;

/** 每 15 分鐘看一次（排程每 5 分鐘呼叫）。回傳現在的狀態；還沒啟用回 "off"。 */
export async function watchGuard(db: D1Database, mailer: Mailer | undefined, guard: GuardService | undefined, now: Date): Promise<"off" | "up" | "down"> {
  if (!guard || now.getUTCMinutes() % 15 >= 5) return "off";
  const nowEpoch = epochSeconds(now);
  // 問不到（保全壞了或被移除）時，用上一次看到它檢查的時間判斷。
  const h = await guard.health().catch(() => null);
  if (h && !h.ready) return "off";
  const prev = await db.prepare("SELECT status, last_checked_epoch FROM eco_uptime_state WHERE url = ?").bind(GUARD_STATE_KEY).first<{ status: "up" | "down"; last_checked_epoch: number }>();
  if (!h && !prev) return "off"; // 從來沒啟用過
  const seen = h ? Math.floor(h.checked_at / 1000) : (prev?.last_checked_epoch ?? nowEpoch);
  const status = nowEpoch - seen > GUARD_SILENT_SECONDS ? "down" : "up";
  const note = status === "up" ? "每 5 分鐘檢查 Cloudflare 用量" : "超過一小時沒有檢查";
  await db
    .prepare("INSERT INTO eco_uptime_state (url, name, status, consecutive_failures, last_checked_at, last_checked_epoch, last_change_at, last_note) VALUES (?, ?, ?, 0, ?, ?, ?, ?) ON CONFLICT(url) DO UPDATE SET status = excluded.status, last_checked_at = excluded.last_checked_at, last_checked_epoch = excluded.last_checked_epoch, last_change_at = CASE WHEN eco_uptime_state.status = excluded.status THEN eco_uptime_state.last_change_at ELSE excluded.last_change_at END, last_note = excluded.last_note")
    .bind(GUARD_STATE_KEY, NAME, status, taipeiIso(new Date(seen * 1000)), seen, taipeiIso(now), note)
    .run();
  if (status !== (prev?.status ?? "up")) {
    await notifyAdmins(db, mailer, {
      push: true, email: true, now, items: [{ name: NAME, alert: status === "down" ? "down" : "recovered", note }], subject: status === "down" ? "用量保全停了" : "用量保全已恢復",
      text: status === "down" ? "用量保全超過一小時沒有檢查 Cloudflare 的用量。這段時間用量異常不會通知您，也不會自動暫停，請找 Claude 處理。" : "用量保全已經恢復，繼續每 5 分鐘檢查一次。",
    });
  }
  return status;
}
