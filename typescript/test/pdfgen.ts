/**
 * Write small, valid PDFs for the tests — no binaries are committed.
 *
 * `writePdf` builds a PDF of plain vector pages. `padTo` grows the file to an exact
 * size with an unused stream object whose body is a hole in a sparse file: the PDF
 * stays valid and renderable, takes almost no disk space, and its size on disk is
 * whatever the test needs — including past the real 200MB caps.
 *
 * The Python tests have the same generator (`python/tests/pdfgen.py`).
 */

import { open } from "node:fs/promises";

/** Width pt, height pt, /Rotate. */
export type Page = [number, number, number];

export const PORTRAIT: Page = [612, 792, 0];

function objects(pages: Page[]): string[] {
  const fontId = 3 + 2 * pages.length;
  const result = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(" ")}] /Count ${pages.length} >>`,
  ];
  pages.forEach(([width, height, rotate], index) => {
    // A filled rectangle plus the page number as text, so pages differ.
    const content =
      `0 0 1 rg 40 40 ${(width / 3).toFixed(0)} ${(height / 4).toFixed(0)} re f ` +
      `BT /F1 36 Tf 60 ${(height / 2).toFixed(0)} Td (Page ${index + 1}) Tj ET`;
    result.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    const rotateEntry = rotate ? ` /Rotate ${rotate}` : "";
    result.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}]${rotateEntry} ` +
        `/Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${3 + 2 * index} 0 R >>`,
    );
  });
  result.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  return result;
}

export async function writePdf(
  path: string,
  pages: Page[] = [PORTRAIT],
  padTo?: number,
): Promise<string> {
  const objs = objects(pages);
  let prefix = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(prefix.length);
    prefix += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });

  // Fixed-width length, so the header does not change size with the hole.
  const padHeader = (hole: number): string =>
    `${objs.length + 1} 0 obj\n<< /Length ${String(hole).padStart(12, "0")} >>\nstream\n`;
  if (padTo !== undefined) {
    offsets.push(prefix.length);
    prefix += padHeader(0);
  }
  const suffix = (hole: number): string => {
    const tail = padTo !== undefined ? "\nendstream\nendobj\n" : "";
    const xref = prefix.length + hole + tail.length;
    return (
      tail +
      `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n` +
      offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
      `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    );
  };

  let hole = 0;
  if (padTo !== undefined) {
    // The xref offset's digit count depends on the hole; a few passes settle it, and
    // the last byte or two is made up with whitespace after %%EOF.
    for (let i = 0; i < 3; i++) hole = padTo - prefix.length - suffix(hole).length;
    if (hole < 0) throw new Error("padTo is smaller than the PDF itself");
    prefix = prefix.slice(0, prefix.length - padHeader(0).length) + padHeader(hole);
  }

  let tail = suffix(hole);
  if (padTo !== undefined) {
    const short = padTo - (prefix.length + hole + tail.length);
    if (short < 0) throw new Error(`padding overshot by ${-short} bytes`);
    tail += " ".repeat(short);
  }
  const file = await open(path, "w");
  try {
    await file.write(Buffer.from(prefix, "latin1"), 0, prefix.length, 0);
    // Written past the end: the gap is a hole, zeros that take no disk space.
    await file.write(Buffer.from(tail, "latin1"), 0, tail.length, prefix.length + hole);
  } finally {
    await file.close();
  }
  return path;
}
