import { describe, it, expect } from "vitest";
import { groupKey, planAlias, scopeCovers, scopeNorm, type AliasMap } from "../src/assist/rules";

const map = (rows: [string, string, string][]): AliasMap => new Map(rows.map(([f, n, l]) => [f, { norm: n, label: l }]));

describe("assist rules", () => {
  it("groupKey ignores spaces, case and width; 無, 不固定 and empty are no group", () => {
    expect(groupKey(" Amy ", new Map())?.norm).toBe("amy");
    expect(groupKey("ＡＭＹ", new Map())?.norm).toBe("amy");
    for (const v of ["", "  ", "無", "不固定", null, 5]) expect(groupKey(v, new Map())).toBeNull();
  });
  it("aliases redirect a spelling to its group", () => {
    const a = map([["小明王", "王小明", "王小明"]]);
    expect(groupKey("小明王", a)).toEqual({ norm: "王小明", label: "王小明" });
    expect(scopeNorm("小明王", a)).toBe("王小明");
    expect(scopeNorm("其他", a)).toBe("其他");
  });
  it("planAlias flattens: spellings merged into a merged spelling follow the new target", () => {
    const existing = map([["b", "a", "A"]]);
    const out = planAlias(existing, ["a"], "c");
    expect(out.map((x) => [x.from_norm, x.to_norm]).sort()).toEqual([["a", "c"], ["b", "c"]]);
    expect(planAlias(existing, ["b"], "a")).toEqual([]); // already in that group
    expect(planAlias(new Map(), ["x"], "x")).toEqual([]); // same spelling
    expect(planAlias(new Map(), [" "], "x")).toEqual([]);
  });
  it("scopeCovers matches by group code or by member id", () => {
    const m = { id: "m1", groups: { center: "南京" } };
    expect(scopeCovers({ type: "center", norm: "南京" }, m)).toBe(true);
    expect(scopeCovers({ type: "center", norm: "新竹" }, m)).toBe(false);
    expect(scopeCovers({ type: "upline_platinum", norm: "南京" }, m)).toBe(false);
    expect(scopeCovers({ type: "member", norm: "m1" }, m)).toBe(true);
    expect(scopeCovers({ type: "member", norm: "m2" }, m)).toBe(false);
  });
});
