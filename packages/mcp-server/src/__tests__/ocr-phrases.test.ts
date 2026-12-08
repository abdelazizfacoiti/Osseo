import { describe, expect, it } from "vitest";
import { ocrPhrases } from "../tools/vision.js";

const word = (text: string, x: number, y: number, width = 40, height = 14) => ({ text, bounds: { x, y, width, height }, center: { x: x + width / 2, y: y + height / 2 }, confidence: 90 });

describe("OCR phrases", () => {
  it("joins neighbouring words on one line, so a two-word query can match", () => {
    const phrases = ocrPhrases([word("Mode", 100, 30), word("Edit", 55, 31), word("File", 5, 300)]);
    expect(phrases.map((phrase) => phrase.text)).toEqual(["Edit Mode"]);
    expect(phrases[0]!.bounds).toEqual({ x: 55, y: 30, width: 85, height: 15 });
  });

  it("keeps words apart when the gap is wide or the line differs", () => {
    expect(ocrPhrases([word("Edit", 0, 0), word("Mode", 400, 0), word("Below", 45, 40)])).toEqual([]);
  });
});
