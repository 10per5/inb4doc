import { expect, test } from "bun:test";
import { parse, roundtrip } from "../helpers/markdown";

// Sub-lists of a task item used to skip the checkbox fixup, so reloading a saved
// file showed "* <input ...>" bullets instead of nested checkboxes.
const SRC = "- [ ] a\n  - [ ] b\n    - [x] c\n- [x] d\n";

test("nested task items parse as tasks with no leftover <input>", () => {
  const json = JSON.stringify(parse(SRC).toJSON());
  expect(json).not.toContain("<input");
  expect(json.match(/"kind":"task"/g)?.length).toBe(4);
});

test("nested task lists are a fixed point and keep their markers", () => {
  const once = roundtrip(SRC);
  expect(once).toContain("  - [ ] b");
  expect(once).toContain("    - [x] c");
  expect(once).not.toContain("<input");
  expect(roundtrip(once)).toBe(once);
});
