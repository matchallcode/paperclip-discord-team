import { describe, expect, it } from "vitest";
import { summarizeExploration } from "../src/exploration-summary.js";

describe("summarizeExploration", () => {
  it("returns zero counts for an empty array", () => {
    expect(summarizeExploration([])).toStrictEqual({ sources: 0, tests: 0, total: 0 });
  });

  it("counts repeated source items", () => {
    expect(summarizeExploration(["source", "source", "source"])).toStrictEqual({ sources: 3, tests: 0, total: 3 });
  });

  it("counts repeated test items", () => {
    expect(summarizeExploration(["test", "test"])).toStrictEqual({ sources: 0, tests: 2, total: 2 });
  });

  it("counts mixed source and test items", () => {
    expect(summarizeExploration(["source", "test", "source"])).toStrictEqual({ sources: 2, tests: 1, total: 3 });
  });

  it("rejects non-array inputs with TypeError", () => {
    for (const input of [null, undefined, "source", 1, false, {}, { 0: "test", length: 1 }]) {
      expect(() => summarizeExploration(input as unknown as string[])).toThrow(TypeError);
    }
  });

  it("rejects a leading hole with TypeError", () => {
    const items = new Array<string>(2);
    items[1] = "source";
    expect(() => summarizeExploration(items)).toThrow(TypeError);
  });

  it("rejects an interior hole with TypeError", () => {
    const items = ["source"];
    items[2] = "test";
    expect(() => summarizeExploration(items)).toThrow(TypeError);
  });

  it("rejects a trailing hole with TypeError", () => {
    const items = ["source", "test"];
    items.length = 3;
    expect(() => summarizeExploration(items)).toThrow(TypeError);
  });

  it("rejects an entirely sparse array with TypeError", () => {
    expect(() => summarizeExploration(new Array<string>(3))).toThrow(TypeError);
  });

  it("rejects a hole with an inherited value with TypeError", () => {
    const items = new Array<string>(1);
    Object.setPrototypeOf(items, ["source"]);
    expect(() => summarizeExploration(items)).toThrow(TypeError);
  });

  it("rejects incorrect capitalization with TypeError", () => {
    for (const item of ["Source", "SOURCE", "Test", "TEST"]) {
      expect(() => summarizeExploration([item])).toThrow(TypeError);
    }
  });

  it("rejects other strings with TypeError", () => {
    for (const item of ["", "other", "sources", "tests", " source", "test "]) {
      expect(() => summarizeExploration(["source", item, "test"])).toThrow(TypeError);
    }
  });

  it("rejects non-string items with TypeError", () => {
    for (const item of [null, undefined, 0, true, {}, ["source"], new String("test")]) {
      expect(() => summarizeExploration(["source", item, "test"] as unknown as string[])).toThrow(TypeError);
    }
  });
});
