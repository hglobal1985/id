// 新會員現在預設就是 Amway 會員（杜杜龍 2026-12-03）；許多舊測試假設「新會員一開始是關閉的」，用這個包裝把新會員先關閉，測試內容不用改。
// 「新會員預設開啟」本身另有測試（amway.test.ts）。
import { upsertMemberByGoogle as upsert } from "../../src/db/identity";

export async function upsertMemberByGoogle(...args: Parameters<typeof upsert>): ReturnType<typeof upsert> {
  const r = await upsert(...args);
  if (r.created) {
    await args[0].prepare("UPDATE members SET amway_enabled = 0 WHERE id = ?").bind(r.member.id).run();
    r.member.amway_enabled = 0;
  }
  return r;
}
