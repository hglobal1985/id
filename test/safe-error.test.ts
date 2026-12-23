import { describe, expect, it } from "vitest";
import { MAX_ERROR_TEXT, errorFrames, errorLog, safeErrorText } from "../src/lib/safe-error";

describe("錯誤紀錄不含個資", () => {
  it("看得出原因的訊息原樣留下", () => {
    for (const m of [
      "app registry unavailable",
      "Network connection lost.",
      "D1_ERROR: Network connection lost.",
      "D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.",
      "D1_ERROR: UNIQUE constraint failed: members.google_sub: SQLITE_CONSTRAINT",
    ]) expect(safeErrorText(m)).toBe(m);
    expect(safeErrorText("Cannot perform I/O on behalf of a different request. I/O objects (such as streams) created in the context of one request handler cannot be accessed")).toMatch(/^Cannot perform I\/O on behalf of a different request\./);
  });

  it("信箱、電話、會員編號、姓名、Token、識別碼一律遮掉", () => {
    const secrets = ["m@example.com", "0912-345-678", "0912345678", "+886912345678", "TW9475831", "9475831", "王小明", "019ab3c4-1111-7222-8333-444455556666", "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456789012345678901", "John Smith"];
    for (const s of secrets) {
      for (const m of [`bad value ${s === "John Smith" ? '"John Smith"' : s} here`, `Unexpected token 'x', "{"name":"${s}","y":1}" is not valid JSON`, `Unexpected token 'x', ..."me":"${s}`]) {
        const out = safeErrorText(m);
        expect(out, m).not.toContain(s);
        if (s.length > 12) expect(out, m).not.toContain(s.slice(4, 14));
      }
    }
    expect(safeErrorText(`x ${"a1".repeat(400)}`)).toBe("x <id>");
    expect(safeErrorText("word ".repeat(200)).length).toBeLessThanOrEqual(MAX_ERROR_TEXT);
  });

  it("只記函式名稱，不記訊息與檔案路徑", () => {
    const stack = "Error: 王小明 m@example.com\n    at load (index.js:12:34)\n    at async getApp (index.js:56:7)\n    at index.js:1:1";
    expect(errorFrames(stack)).toBe("load<getApp");
    expect(errorLog("x")).toEqual({ error: "string", message: "", at: "" });
    expect(errorLog(new Error("app registry unavailable"))).toMatchObject({ error: "Error", message: "app registry unavailable" });
  });
});
