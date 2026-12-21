import { describe, expect, it } from "vitest";
import { jsonValueSchema } from "../src/schema.js";

describe("recursive JSON validation", () => {
  it("reuses its validator while validating and cloning large nested captures", () => {
    const input = { nodes: Array.from({ length: 10_000 }, (_, id) => ({ id, label: `Node ${id}`, flags: [true, false, null], meta: { value: id / 10 } })) };
    const parsed = jsonValueSchema.parse(input);
    expect(parsed).toEqual(input);
    expect(parsed).not.toBe(input);
  });
  it.each([Infinity, NaN, undefined, () => undefined, 1n])("rejects non-JSON nested values (%s)", value => {
    expect(jsonValueSchema.safeParse({ nested: [{ value }] }).success).toBe(false);
  });
});
