import { expect, test } from "bun:test";
import { TabGroup } from "@/stores/tabs-store";

const group = (...paths: string[]) => {
  const g = new TabGroup();
  paths.forEach((p) => g.open(p));
  return g;
};

test("a new tab opens right after the active one and becomes active", () => {
  const g = group("a", "b", "c");
  g.open("a");
  g.open("d");
  expect(g.list()).toEqual(["a", "d", "b", "c"]);
  expect(g.active()).toBe("d");
});

test("re-opening an open path only activates it", () => {
  const g = group("a", "b");
  g.open("a");
  expect(g.list()).toEqual(["a", "b"]);
  expect(g.active()).toBe("a");
});

test("closing the active tab picks the one that slid into its slot", () => {
  const g = group("a", "b", "c");
  g.open("b");
  expect(g.close("b")).toBe("c");
  expect(g.list()).toEqual(["a", "c"]);
});

test("closing the last-slot active tab falls back to the previous one", () => {
  const g = group("a", "b");
  expect(g.close("b")).toBe("a");
});

test("closing a background tab keeps the active one and returns null", () => {
  const g = group("a", "b", "c");
  expect(g.close("a")).toBeNull();
  expect(g.active()).toBe("c");
});

test("closing a folder closes everything under it, not look-alike siblings", () => {
  const g = group("docs/a", "docs/b", "docs-old/c");
  g.close("docs");
  expect(g.list()).toEqual(["docs-old/c"]);
});

test("rename keeps position and active state", () => {
  const g = group("a", "b", "c");
  g.open("b");
  g.rename("b", "x");
  expect(g.list()).toEqual(["a", "x", "c"]);
  expect(g.active()).toBe("x");
});

test("step wraps and needs two tabs", () => {
  expect(group("a").step(1)).toBeNull();
  const g = group("a", "b");
  expect(g.step(1)).toBe("a");
  expect(g.step(-1)).toBe("a");
});

test("restore replaces the strip, dedupes, and falls back to the first tab", () => {
  const g = group("x");
  g.restore(["a", "b", "a"], "zzz");
  expect(g.list()).toEqual(["a", "b"]);
  expect(g.active()).toBe("a");
  g.restore(["a", "b"], "b");
  expect(g.active()).toBe("b");
  g.restore([], "");
  expect(g.list()).toEqual([]);
  expect(g.active()).toBe("");
});
