/**
 * The optional PDF renderer: rendering a PDF too large to send into page images.
 *
 * Real PDFs, generated per test (`writePdf`) and grown to the real caps with a sparse
 * hole, so the sizes here are the real 200MB ones and nothing large is ever written
 * to disk. The matching Python tests live in `python/tests/test_pdf_fallback.py` and
 * pin the same cases: on the same input, both clients must send the same files with
 * the same `pages`. Behaviour *without* the renderer is in client.test.ts, which
 * runs with the renderer hidden.
 */

import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  Image2PPTClient,
  InvalidFileError,
  MAX_PAGES_PER_JOB,
  MAX_PDF_FILE_BYTES,
  MAX_UPLOAD_BYTES,
  PagesOutOfRangeError,
  TooManySlidesError,
} from "../src/index.js";
import { formatPages, pagesPerFile, parsePages } from "../src/pages.js";
import { RENDER_LONG_EDGE, RenderablePdf, loadRenderer, renderSize } from "../src/pdf-render.js";
import { PORTRAIT, type Page, writePdf } from "./pdfgen.js";

// Lets a test replace image compression; every other test gets the real one.
const compressOverride = vi.hoisted(() => ({
  fn: undefined as undefined | ((raw: Buffer, mime: string) => Promise<{ buffer: Buffer; mime: string }>),
}));
vi.mock("../src/compress.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/compress.js")>();
  return {
    ...mod,
    compressImageForUpload: (raw: Buffer, mime: string) =>
      compressOverride.fn ? compressOverride.fn(raw, mime) : mod.compressImageForUpload(raw, mime),
  };
});

const MB = 1024 * 1024;
let dir: string;

// Real rendering: a hundred pages take a few seconds on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "image2ppt-pdf-"));
});

afterEach(async () => {
  compressOverride.fn = undefined;
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

type RecordingFetch = typeof fetch & { calls: Array<{ url: string; init: RequestInit }> };

function fetchScript(handler: (n: number) => Response): RecordingFetch {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: unknown, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return handler(calls.length);
  }) as unknown as RecordingFetch;
  impl.calls = calls;
  return impl;
}

const accepted = (): RecordingFetch =>
  fetchScript(
    (n) =>
      new Response(JSON.stringify({ jobId: `j${n}`, status: "pending" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
  );

const refused = (): RecordingFetch =>
  fetchScript(() => {
    throw new Error("no HTTP request should have been made");
  });

const client = (f: RecordingFetch): Image2PPTClient =>
  new Image2PPTClient({ apiKey: "i2p_live_test", fetch: f });

interface Sent {
  names: string[];
  pages: string | undefined;
  /** The bytes of each file part, in order. */
  bodies: Buffer[];
}

/** Filenames, `pages` field and file bodies of the `index`-th POST. */
async function sent(f: RecordingFetch, index = 0): Promise<Sent> {
  const call = f.calls.filter((c) => c.init.method === "POST")[index]!;
  const payload = Buffer.from(await new Response(call.init.body).arrayBuffer());
  const boundary = (call.init.headers as Record<string, string>)["Content-Type"]!.match(
    /boundary=(.+)$/,
  )![1]!;
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const names: string[] = [];
  const bodies: Buffer[] = [];
  let pages: string | undefined;
  let position = payload.indexOf(`--${boundary}`);
  while (position !== -1) {
    const afterBoundary = position + 2 + boundary.length; // past "--" boundary
    if (payload.subarray(afterBoundary, afterBoundary + 2).toString() === "--") break;
    const headerStart = afterBoundary + 2; // past CRLF
    const headerEnd = payload.indexOf("\r\n\r\n", headerStart);
    const header = payload.subarray(headerStart, headerEnd).toString("latin1");
    const end = payload.indexOf(delimiter, headerEnd + 4);
    const body = payload.subarray(headerEnd + 4, end);
    const filename = header.match(/filename="([^"]+)"/)?.[1];
    if (filename) {
      names.push(filename);
      bodies.push(body);
    } else if (header.includes('name="pages"')) {
      pages = body.toString("utf8");
    }
    position = end + 2;
  }
  return { names, pages, bodies };
}

async function image(name: string): Promise<string> {
  const path = join(dir, name);
  await sharp({ create: { width: 8, height: 8, channels: 3, background: "#781ec8" } })
    .png()
    .toFile(path);
  return path;
}

const pdf = (name: string, pages: Page[] = [PORTRAIT], padTo?: number): Promise<string> =>
  writePdf(join(dir, name), pages, padTo);

const times = (count: number, page: Page = PORTRAIT): Page[] =>
  Array.from({ length: count }, () => page);

// --------------------------------------------------------------------------- //
// The pixel size of a rendered page — identical in both SDKs
// --------------------------------------------------------------------------- //
describe("render size", () => {
  it.each([
    [[612, 792], [1545, 2000]], // US Letter portrait
    [[792, 612], [2000, 1545]],
    [[842, 595], [2000, 1413]], // A4 landscape
    [[960, 540], [2000, 1125]], // 16:9 slide
    [[100, 100], [2000, 2000]], // small pages are scaled up, as the API does
    [[2000, 1000.5], [2000, 1001]], // half rounds up, not to even
    [[0.5, 1000], [1, 2000]], // never zero
  ])("%j points -> %j pixels", (points, pixels) => {
    expect(renderSize(points[0]!, points[1]!)).toEqual(pixels);
  });

  it("renders pages at the long edge, rotated ones included", async () => {
    const path = await pdf("doc.pdf", [PORTRAIT, [612, 792, 90], [842, 595, 0]]);
    const renderer = (await loadRenderer())!;
    const sizes: Array<[number, number]> = [];
    try {
      const doc = await RenderablePdf.open(renderer, path);
      expect(doc.pageCount).toBe(3);
      for (const page of [1, 2, 3]) {
        const meta = await sharp(await doc.renderPng(page)).metadata();
        expect(meta.format).toBe("png");
        expect(meta.channels).toBe(3);
        sizes.push([meta.width!, meta.height!]);
      }
      doc.close();
    } finally {
      renderer.destroy();
    }
    expect(sizes).toEqual([
      [1545, 2000],
      [2000, 1545],
      [2000, 1413],
    ]);
    expect(Math.max(...sizes.flat())).toBe(RENDER_LONG_EDGE);
  });
});

// --------------------------------------------------------------------------- //
// Resolving a page selection across files
// --------------------------------------------------------------------------- //
describe("page selection across files", () => {
  it("follows the end-to-end numbering", () => {
    // image (1), 3-page PDF (2-4), 2-page PDF (5-6), image (7)
    const counts = [1, 3, 2, 1];
    expect(pagesPerFile(parsePages("1,3-5,7"), counts)).toEqual([[1], [2, 3], [1], [1]]);
    expect(pagesPerFile(parsePages("2-4"), counts)).toEqual([[], [1, 2, 3], [], []]);
    expect(pagesPerFile(parsePages("4,2,2-3"), counts)).toEqual([[], [1, 2, 3], [], []]);
  });

  it("formats page numbers", () => {
    expect(formatPages([1, 2, 3, 4, 6])).toBe("1-4,6");
    expect(formatPages([2])).toBe("2");
    expect(formatPages([1, 3, 5, 6])).toBe("1,3,5-6");
  });
});

// --------------------------------------------------------------------------- //
// With the renderer
// --------------------------------------------------------------------------- //
describe("with the renderer", () => {
  it("never renders a PDF that fits", async () => {
    // Exported PDFs are vector and far smaller than their pages as images:
    // rendering one that fits would only make the upload bigger.
    const doc = await pdf("doc.pdf", times(2), 150 * MB);
    const open = vi.spyOn(RenderablePdf, "open");
    const f = accepted();

    await client(f).submit([doc]);

    expect(open).not.toHaveBeenCalled();
    const { names, pages } = await sent(f);
    expect(names).toEqual(["doc.pdf"]);
    expect(pages).toBeUndefined();
  });

  it("sends a PDF over its cap as page images", async () => {
    const big = await pdf("big.pdf", [PORTRAIT, [612, 792, 90]], MAX_PDF_FILE_BYTES + 1);
    const f = accepted();

    await client(f).submit([big]);

    const { names, pages, bodies } = await sent(f);
    expect(names).toEqual(["big-page-1.png", "big-page-2.png"]);
    expect(pages).toBeUndefined();
    const sizes = await Promise.all(
      bodies.map(async (body) => {
        const meta = await sharp(body).metadata();
        return [meta.width, meta.height];
      }),
    );
    expect(sizes).toEqual([
      [1545, 2000],
      [2000, 1545],
    ]);
  });

  it("renders only the largest PDF when the total is too much", async () => {
    const img = await image("cover.png");
    const a = await pdf("a.pdf", times(3), 190 * MB);
    const b = await pdf("b.pdf", [PORTRAIT], 11 * MB);
    const f = accepted();

    await client(f).submit([img, b, a]);

    const { names, pages } = await sent(f);
    expect(names).toEqual(["cover.png", "b.pdf", "a-page-1.png", "a-page-2.png", "a-page-3.png"]);
    expect(pages).toBeUndefined();
  });

  it("renders the earlier of two equal PDFs and stops once it fits", async () => {
    const a = await pdf("a.pdf", [PORTRAIT], 101 * MB);
    const b = await pdf("b.pdf", [PORTRAIT], 101 * MB);
    const f = accepted();

    await client(f).submit([a, b]);

    const { names, pages } = await sent(f);
    expect(names).toEqual(["a-page-1.png", "b.pdf"]);
    expect(pages).toBeUndefined();
  });

  it("resolves a selection on the client and renumbers what is sent", async () => {
    // one.png is page 1, a.pdf pages 2-4, b.pdf pages 5-6, two.png page 7. Only
    // a.pdf's selected pages are rendered; b.pdf goes as it is, so the selection sent
    // is renumbered to what is actually uploaded.
    const one = await image("one.png");
    const a = await pdf("a.pdf", times(3), 190 * MB);
    const b = await pdf("b.pdf", times(2), 11 * MB);
    const two = await image("two.png");
    const f = accepted();

    await client(f).submit([one, a, b, two], { pages: "1,3-5,7" });

    const { names, pages } = await sent(f);
    expect(names).toEqual(["one.png", "a-page-2.png", "a-page-3.png", "b.pdf", "two.png"]);
    // one(1) a-2(2) a-3(3) b.pdf(4-5, only its page 1 selected) two(6)
    expect(pages).toBe("1-4,6");
  });

  it("leaves out a file with nothing selected", async () => {
    // As the service does: a file none of whose pages are selected is not converted,
    // so it is not sent either. When everything sent is selected, no pages field is
    // sent at all.
    const img = await image("one.png");
    const big = await pdf("big.pdf", times(3), MAX_PDF_FILE_BYTES + 1);
    const small = await pdf("small.pdf", times(2));
    const f = accepted();

    await client(f).submit([img, big, small], { pages: "2,4" });

    const { names, pages } = await sent(f);
    expect(names).toEqual(["big-page-1.png", "big-page-3.png"]);
    expect(pages).toBeUndefined();
  });

  it("renders nothing when leaving out unselected files is enough", async () => {
    // Two 120MB PDFs are too much together, but only one is selected: it fits as it
    // is, and nothing is rendered.
    const a = await pdf("a.pdf", [PORTRAIT], 120 * MB);
    const b = await pdf("b.pdf", times(2), 120 * MB);
    const render = vi.spyOn(RenderablePdf.prototype, "renderPng");
    const f = accepted();

    await client(f).submit([a, b], { pages: "3" });

    expect(render).not.toHaveBeenCalled();
    const { names, pages } = await sent(f);
    expect(names).toEqual(["b.pdf"]);
    expect(pages).toBe("2");
  });

  it("checks the exact page count before rendering anything", async () => {
    const big = await pdf("big.pdf", times(MAX_PAGES_PER_JOB + 1), MAX_PDF_FILE_BYTES + 1);
    const render = vi.spyOn(RenderablePdf.prototype, "renderPng");

    const err = await client(refused()).submit([big]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TooManySlidesError);
    expect((err as Error).message).toContain(`${MAX_PAGES_PER_JOB + 1} pages`);
    expect(render).not.toHaveBeenCalled();

    // With a selection of at most the limit, the same PDF is fine.
    render.mockRestore();
    const f = accepted();
    await client(f).submit([big], { pages: `${MAX_PAGES_PER_JOB + 1}` });
    expect((await sent(f)).names).toEqual([`big-page-${MAX_PAGES_PER_JOB + 1}.png`]);
  });

  it("refuses a selection past the end now that the total is known", async () => {
    const big = await pdf("big.pdf", times(3), MAX_PDF_FILE_BYTES + 1);
    const f = refused();

    const err = await client(f).submit([big], { pages: "2-4" }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PagesOutOfRangeError);
    expect((err as Error).message).toContain("has 3 pages");
    expect(f.calls).toHaveLength(0);
  });

  it("refuses what is still too large once everything is rendered", async () => {
    // Every image, rendered pages included, "compresses" to 30MB: six images are
    // 180MB, and the 30MB PDF rendered is another 30MB — still over 200MB.
    const heavy = Buffer.alloc(30 * MB);
    compressOverride.fn = async () => ({ buffer: heavy, mime: "image/jpeg" });
    const images: string[] = [];
    for (let i = 0; i < 6; i++) images.push(await image(`p${i}.png`));
    const doc = await pdf("doc.pdf", [PORTRAIT], 30 * MB);
    const f = refused();

    const err = await client(f).submit([...images, doc]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(InvalidFileError);
    expect((err as InvalidFileError).code).toBe("PAYLOAD_TOO_LARGE");
    expect((err as Error).message).not.toContain("@hyzyla/pdfium"); // it is installed
    expect(f.calls).toHaveLength(0);
  });

  it("calls an unreadable oversized PDF an invalid PDF", async () => {
    const path = join(dir, "broken.pdf");
    await writeFile(path, "%PDF-1.7\n"); // says it is a PDF; the rest cannot be read as one
    await truncate(path, MAX_PDF_FILE_BYTES + 1);
    const f = refused();

    const err = await client(f).submit([path]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(InvalidFileError);
    expect((err as InvalidFileError).code).toBe("INVALID_PDF");
    expect(f.calls).toHaveLength(0);
  });

  it("refuses an image over its cap before any rendering", async () => {
    const heavy = Buffer.alloc(36 * MB);
    compressOverride.fn = async () => ({ buffer: heavy, mime: "image/jpeg" });
    const img = await image("huge.png");
    const big = await pdf("big.pdf", [PORTRAIT], MAX_PDF_FILE_BYTES + 1);
    const open = vi.spyOn(RenderablePdf, "open");

    const err = await client(refused()).submit([img, big]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(InvalidFileError);
    expect((err as Error).message).toContain("huge.png");
    expect(open).not.toHaveBeenCalled();
  });

  it("leaves the request cap itself alone: exactly 200MB of PDFs fits as it is", async () => {
    const half = Math.floor(MAX_UPLOAD_BYTES / 2);
    const a = await pdf("a.pdf", [PORTRAIT], half);
    const b = await pdf("b.pdf", [PORTRAIT], MAX_UPLOAD_BYTES - half);
    const open = vi.spyOn(RenderablePdf, "open");
    const f = accepted();

    await client(f).submit([a, b]);

    expect(open).not.toHaveBeenCalled();
    expect(f.calls).toHaveLength(1);
  });
});

// --------------------------------------------------------------------------- //
// submitAll / convertAll
// --------------------------------------------------------------------------- //
describe("submitAll with the renderer", () => {
  it("batches the pages of an oversized PDF as images", async () => {
    const img = await image("cover.png");
    const big = await pdf("big.pdf", times(3), MAX_PDF_FILE_BYTES + 1);
    const small = await pdf("small.pdf");
    const f = accepted();

    const jobs = await client(f).submitAll([img, big, small]);

    expect(jobs.map((job) => job.jobId)).toEqual(["j1", "j2"]);
    expect((await sent(f, 0)).names).toEqual([
      "cover.png",
      "big-page-1.png",
      "big-page-2.png",
      "big-page-3.png",
    ]);
    expect((await sent(f, 1)).names).toEqual(["small.pdf"]);
  });

  it("renders a batch's pages again when it is sent, not all of them up front", async () => {
    // Planning keeps only each page's size, so memory does not grow with the page
    // count; each batch renders its own pages just before it goes out.
    const big = await pdf("big.pdf", times(3), MAX_PDF_FILE_BYTES + 1);
    const render = vi.spyOn(RenderablePdf.prototype, "renderPng");
    const f = accepted();

    await client(f).submitAll([big]);

    expect(render.mock.calls.map(([page]) => page)).toEqual([1, 2, 3, 1, 2, 3]);
    expect((await sent(f, 0)).names).toEqual([
      "big-page-1.png",
      "big-page-2.png",
      "big-page-3.png",
    ]);
  });

  it("checks a batch again after rendering it for sending", async () => {
    // Rendering is deterministic, but the batch that goes out is still checked: if a
    // page came out over its cap this time, nothing is sent.
    const big = await pdf("big.pdf", times(2), MAX_PDF_FILE_BYTES + 1);
    let renders = 0;
    compressOverride.fn = async () => {
      renders += 1;
      return {
        buffer: Buffer.alloc(renders <= 2 ? 1024 : 36 * MB),
        mime: "image/jpeg",
      };
    };
    const f = refused();

    const err = await client(f).submitAll([big]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(InvalidFileError);
    expect((err as InvalidFileError).code).toBe("INVALID_FILE");
    expect(renders).toBe(4); // two planned, two rendered again, then refused
    expect(f.calls).toHaveLength(0);
  });

  it("splits a long oversized PDF at the page limit", async () => {
    const big = await pdf("big.pdf", times(MAX_PAGES_PER_JOB + 2), MAX_PDF_FILE_BYTES + 1);
    const f = accepted();

    await client(f).submitAll([big]);

    expect((await sent(f, 0)).names).toHaveLength(MAX_PAGES_PER_JOB);
    expect((await sent(f, 1)).names).toEqual([
      `big-page-${MAX_PAGES_PER_JOB + 1}.png`,
      `big-page-${MAX_PAGES_PER_JOB + 2}.png`,
    ]);
  });
});
