/** 用量保全（杜杜龍 2026-12-24）：每 5 分鐘看一次整個寰宇 Cloudflare 帳號的用量，異常就寄信，必要時暫停背景工作。 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { check, health, overview, paused, resume, saveKey, setCycleDay, type GuardEnv } from "./guard";

/** 給會員中心後台用的內部入口（沒有公開網址）；「是不是超級管理員」由會員中心檢查。 */
export class Settings extends WorkerEntrypoint<GuardEnv> {
  overview() {
    return overview(this.env);
  }
  health() {
    return health(this.env);
  }
  saveKey(input: { key: string; email: string }) {
    return saveKey(this.env, input);
  }
  resume(app: string) {
    return resume(this.env, app);
  }
  setCycleDay(day: number) {
    return setCycleDay(this.env, day);
  }
}

/** 給各 App 用的內部入口：背景工作開始前問 paused(代號)。 */
export class Gate extends WorkerEntrypoint<GuardEnv> {
  paused(app: string) {
    return paused(this.env, String(app));
  }
}

export default {
  scheduled: (_event, env) => check(env),
} satisfies ExportedHandler<GuardEnv>;
