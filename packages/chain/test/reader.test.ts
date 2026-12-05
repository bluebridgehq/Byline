import { describe, expect, it } from "vitest";
import { decodeCborText } from "../src/reader.ts";

const text = (s: string) => {
  const body = Buffer.from(s, "utf8");
  const n = body.length;
  const head = n < 24 ? [0x60 | n] : n < 256 ? [0x78, n] : [0x79, n >> 8, n & 0xff];
  return new Uint8Array([...head, ...body]);
};

describe("decodeCborText", () => {
  it("reads bounty memos of every length form", () => {
    expect(decodeCborText(text("o/r#2"))).toBe("o/r#2");
    expect(decodeCborText(text("bluebridgehq/byline-demo#17"))).toBe("bluebridgehq/byline-demo#17");
    expect(decodeCborText(text("x".repeat(300)))).toBe("x".repeat(300));
  });

  it("returns null for anything that is not one whole text string", () => {
    expect(decodeCborText(new Uint8Array([]))).toBeNull();
    expect(decodeCborText(new Uint8Array([0x45, 1, 2, 3, 4, 5]))).toBeNull();
    expect(decodeCborText(new Uint8Array([...text("abc"), 0]))).toBeNull();
  });
});
