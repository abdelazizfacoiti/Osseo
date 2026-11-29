/** One word from Windows OCR, in picture pixels. */
export interface OcrWord {
  text: string;
  line: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrReply {
  width: number;
  height: number;
  words: OcrWord[] | null;
}

/**
 * Windows OCR results written as the table Tesseract prints, so they go through the same parsing and redaction
 * as on Linux. Windows reports no confidence, so each word gets 90.
 */
export function toTesseractTsv(reply: OcrReply): string {
  const rows = ["level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext", `1\t1\t0\t0\t0\t0\t0\t0\t${reply.width}\t${reply.height}\t-1\t`];
  let line = -1;
  let word = 0;
  for (const item of reply.words ?? []) {
    word = item.line === line ? word + 1 : 1;
    line = item.line;
    rows.push([5, 1, 1, 1, item.line, word, item.x, item.y, item.width, item.height, 90, item.text.replace(/[\t\r\n]+/g, " ")].join("\t"));
  }
  return rows.join("\n");
}
