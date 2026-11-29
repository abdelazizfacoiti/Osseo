import { describe, expect, it } from "vitest";
import { parseTesseractTsv } from "@osseo/os-linux";
import { toTesseractTsv } from "@osseo/os-windows";

describe("toTesseractTsv", () => {
  const word = (text: string, line: number, x: number) => ({ text, line, x, y: line * 20, width: 40, height: 16 });

  it("keeps the picture size, word boxes and lines through the Tesseract parser", () => {
    const parsed = parseTesseractTsv(toTesseractTsv({ width: 800, height: 600, words: [word("Delete", 1, 10), word("account", 1, 60), word("Save\tnow", 2, 10)] }));
    expect([parsed.width, parsed.height]).toEqual([800, 600]);
    expect(parsed.items.map((item) => item.text)).toEqual(["Delete", "account", "Save now"]);
    expect(parsed.items[1]!.bounds).toEqual({ x: 60, y: 20, width: 40, height: 16 });
    expect(parsed.groups.map((group) => group.text)).toEqual(["Delete account", "Save now"]);
  });

  it("goes through the same redaction as Linux, and an empty picture has no words", () => {
    const parsed = parseTesseractTsv(toTesseractTsv({ width: 10, height: 10, words: [word("ada@example.com", 1, 0)] }));
    expect(parsed.items[0]!.redacted).toBe(true);
    expect(parsed.items[0]!.text).toBe("[redacted-email]");
    expect(parsed.redactionCounts).toEqual({ email: 1 });
    expect(parseTesseractTsv(toTesseractTsv({ width: 10, height: 10, words: null })).items).toEqual([]);
  });
});
