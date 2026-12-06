/**
 * Unit tests for upload-size limits and batch planning.
 *
 * Pure functions only: no client, no files, no network. Sizes are plain numbers,
 * so these run instantly and stay readable.
 */

import { describe, expect, it } from "vitest";

import {
  BATCH_TARGET_BYTES,
  InvalidFileError,
  MAX_FILE_BYTES,
  MAX_IMAGE_FILE_BYTES,
  MAX_PAGES_PER_JOB,
  MAX_PDF_FILE_BYTES,
  MAX_UPLOAD_BYTES,
  TooManySlidesError,
  type UploadItem,
  checkFileSize,
  checkSubmission,
  planBatches,
} from "../src/index.js";
// Not exported from the package root — Python keeps `format_bytes` private too, and
// the two SDKs must present the same public surface.
import { formatBytes } from "../src/limits.js";

const img = (path: string, size = 1): UploadItem => ({ path, size, isPdf: false });
const pdf = (path: string, size = 1): UploadItem => ({ path, size, isPdf: true });

/** Batches as lists of file names, so assertions read like the input. */
const names = (batches: UploadItem[][]): string[][] =>
  batches.map((batch) => batch.map((item) => item.path));

// --------------------------------------------------------------------------- //
// checkFileSize — a property of the file, not of the request
//
// Images and PDFs have different caps. The image cap is STRICTER than the request
// cap (35MB vs 200MB), so an image can sit comfortably inside a request and still be
// rejected by the server every time. A PDF may be as large as a whole request.
// --------------------------------------------------------------------------- //
describe("checkFileSize", () => {
  it("pins the published numbers", () => {
    expect(MAX_IMAGE_FILE_BYTES).toBe(35 * 1024 * 1024);
    expect(MAX_PDF_FILE_BYTES).toBe(200 * 1024 * 1024);
    expect(MAX_UPLOAD_BYTES).toBe(200 * 1024 * 1024);
    expect(MAX_PAGES_PER_JOB).toBe(100);
    expect(MAX_FILE_BYTES).toBe(MAX_IMAGE_FILE_BYTES); // the old name, for images
  });

  it("accepts an image sitting exactly on its cap", () => {
    expect(() => checkFileSize("ok.png", MAX_IMAGE_FILE_BYTES, false)).not.toThrow();
  });

  it("refuses an image one byte over, naming it", () => {
    expect(() => checkFileSize("big.png", MAX_IMAGE_FILE_BYTES + 1, false)).toThrow(
      InvalidFileError,
    );
    try {
      checkFileSize("big.png", MAX_IMAGE_FILE_BYTES + 1, false);
    } catch (err) {
      expect((err as InvalidFileError).code).toBe("INVALID_FILE");
      expect((err as Error).message).toContain("big.png");
    }
  });

  it("holds a PDF to its own larger cap", () => {
    expect(() => checkFileSize("doc.pdf", 40 * 1024 * 1024, true)).not.toThrow();
    expect(() => checkFileSize("doc.pdf", MAX_PDF_FILE_BYTES, true)).not.toThrow();
    try {
      checkFileSize("doc.pdf", MAX_PDF_FILE_BYTES + 1, true);
      throw new Error("not refused");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidFileError);
      expect((err as InvalidFileError).code).toBe("INVALID_FILE");
      expect((err as Error).message).toContain("doc.pdf");
    }
  });

  it("lets the extension decide when isPdf is left out", () => {
    // The two-argument call keeps working, and judges a .pdf as a PDF.
    expect(() => checkFileSize("doc.PDF", 40 * 1024 * 1024)).not.toThrow();
    expect(() => checkFileSize("photo.png", 40 * 1024 * 1024)).toThrow(InvalidFileError);
  });

  it("holds images to a cap stricter than the request cap", () => {
    // Guards the reason this check exists: without it, an image between the two
    // caps looks submittable to the batch planner and never is.
    expect(MAX_IMAGE_FILE_BYTES).toBeLessThan(MAX_UPLOAD_BYTES);
    const between = Math.floor((MAX_IMAGE_FILE_BYTES + MAX_UPLOAD_BYTES) / 2);
    expect(() => checkSubmission(between, 1)).not.toThrow(); // request cap is happy
    expect(() => checkFileSize("between.png", between, false)).toThrow(InvalidFileError);
    expect(() => checkFileSize("between.pdf", between, true)).not.toThrow();
  });

  it("is never stricter than the documented cap", () => {
    // The published limit must be reachable — refusing what the server accepts is
    // the same class of bug as letting through what it does not, only with the
    // client doing the refusing. The batch planner may be conservative (splitting
    // one batch earlier costs nothing); this gate may not be.
    expect(() => checkSubmission(MAX_UPLOAD_BYTES, 1)).not.toThrow();
    expect(BATCH_TARGET_BYTES).toBeLessThan(MAX_UPLOAD_BYTES);
  });
});

// --------------------------------------------------------------------------- //
// checkSubmission — the pre-flight gate
// --------------------------------------------------------------------------- //
describe("checkSubmission", () => {
  it("accepts a submission sitting exactly on both limits", () => {
    expect(() => checkSubmission(MAX_UPLOAD_BYTES, MAX_PAGES_PER_JOB)).not.toThrow();
  });

  it("rejects one byte over the size cap", () => {
    expect(() => checkSubmission(MAX_UPLOAD_BYTES + 1, 1)).toThrow(InvalidFileError);
    try {
      checkSubmission(MAX_UPLOAD_BYTES + 1, 1);
    } catch (err) {
      expect((err as InvalidFileError).code).toBe("PAYLOAD_TOO_LARGE");
    }
  });

  it("rejects one page over the page cap", () => {
    expect(() => checkSubmission(1, MAX_PAGES_PER_JOB + 1)).toThrow(TooManySlidesError);
  });
});

// --------------------------------------------------------------------------- //
// planBatches — size splitting
// --------------------------------------------------------------------------- //
describe("planBatches size splitting", () => {
  it("plans nothing for empty input", () => {
    expect(planBatches([])).toEqual([]);
  });

  it("refuses a single oversized image — no split can help", () => {
    // The planner applies the image cap, so it stops at 35MB not 200MB.
    expect(() => planBatches([img("huge.png", MAX_IMAGE_FILE_BYTES + 1)])).toThrow(
      InvalidFileError,
    );
    try {
      planBatches([img("huge.png", MAX_IMAGE_FILE_BYTES + 1)]);
    } catch (err) {
      expect((err as InvalidFileError).code).toBe("INVALID_FILE");
      expect((err as Error).message).toContain("huge.png");
    }
  });

  it("refuses an image between the two caps", () => {
    // The regression this guards: it fits the request cap, so the planner used to
    // build a batch for it that the server would reject every single time.
    const between = Math.floor((MAX_IMAGE_FILE_BYTES + BATCH_TARGET_BYTES) / 2);
    expect(() => planBatches([img("doomed.png", between)])).toThrow(InvalidFileError);
  });

  it("holds a PDF to the PDF cap", () => {
    // A PDF the size of a whole request is planned, alone; one byte more is not.
    expect(names(planBatches([pdf("full.pdf", MAX_PDF_FILE_BYTES)]))).toEqual([["full.pdf"]]);
    expect(() => planBatches([pdf("over.pdf", MAX_PDF_FILE_BYTES + 1)])).toThrow(
      InvalidFileError,
    );
  });

  it("scaled the batch target with the request cap", () => {
    // 180MB under 200MB: the same margin the planner had under the old caps.
    expect(BATCH_TARGET_BYTES).toBe(180 * 1024 * 1024);
  });

  // Sixths: the largest image (35MB) is under a sixth of the 180MB batch target.
  const sixth = Math.floor(BATCH_TARGET_BYTES / 6);
  const rest = BATCH_TARGET_BYTES - 5 * sixth;
  const five = (): UploadItem[] => [0, 1, 2, 3, 4].map((i) => img(`f${i}`, sixth));

  it("keeps a batch filled exactly to the target as one batch", () => {
    const batches = planBatches([...five(), img("last", rest)]);
    expect(batches).toHaveLength(1);
  });

  it("starts a second batch one byte past the target", () => {
    const batches = planBatches([...five(), img("last", rest + 1)]);
    expect(batches.map((b) => b.length)).toEqual([5, 1]);
    expect(names(batches)[1]).toEqual(["last"]);
  });

  it("splits max-size images by the batch target", () => {
    // The largest legal image is 35MB: five fit the 180MB batch target, a sixth
    // would blow it and must go to a new batch — none is refused.
    const batches = planBatches(
      [0, 1, 2, 3, 4, 5].map((i) => img(`f${i}`, MAX_IMAGE_FILE_BYTES)),
    );
    expect(batches.map((b) => b.length)).toEqual([5, 1]);
  });
});

// --------------------------------------------------------------------------- //
// planBatches — page splitting
// --------------------------------------------------------------------------- //
describe("planBatches page splitting", () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_v, i) => img(`p${i}`));

  it("keeps exactly the page limit in one batch", () => {
    const batches = planBatches(many(MAX_PAGES_PER_JOB));
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(MAX_PAGES_PER_JOB);
  });

  it("splits off one image past the page limit", () => {
    const batches = planBatches(many(MAX_PAGES_PER_JOB + 1));
    expect(batches.map((b) => b.length)).toEqual([MAX_PAGES_PER_JOB, 1]);
    expect(names(batches)[1]).toEqual([`p${MAX_PAGES_PER_JOB}`]);
  });
});

// --------------------------------------------------------------------------- //
// planBatches — PDFs and ordering
// --------------------------------------------------------------------------- //
describe("planBatches PDFs and ordering", () => {
  it("gives each PDF its own batch", () => {
    expect(names(planBatches([pdf("one.pdf"), pdf("two.pdf")]))).toEqual([
      ["one.pdf"],
      ["two.pdf"],
    ]);
  });

  it("splits the images around a PDF — its page count is unknown here", () => {
    expect(names(planBatches([img("a"), pdf("doc.pdf"), img("b")]))).toEqual([
      ["a"],
      ["doc.pdf"],
      ["b"],
    ]);
  });

  it("preserves order and plans the same input the same way twice", () => {
    const items = [img("a", 10), img("b", 20), pdf("c.pdf", 30), img("d", 40)];
    const first = names(planBatches(items));
    expect(first).toEqual([["a", "b"], ["c.pdf"], ["d"]]);
    expect(names(planBatches(items))).toEqual(first);
  });
});

// --------------------------------------------------------------------------- //
// formatBytes — mirrors the Python test of the same name
// --------------------------------------------------------------------------- //
describe("formatBytes", () => {
  it("does not round a small overage down to zero", () => {
    // Otherwise the error reads "200.0MB, over the 200.0MB limit (0.0MB too much)" —
    // self-contradictory, and it looks like the check itself is broken. That is
    // exactly how it printed against the real server.
    expect(formatBytes(1)).toBe("1B");
    expect(formatBytes(32 * 1024)).toBe("32.0KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0MB");

    expect(() => checkSubmission(MAX_UPLOAD_BYTES + 1, 1)).toThrow(InvalidFileError);
    try {
      checkSubmission(MAX_UPLOAD_BYTES + 1, 1);
    } catch (err) {
      expect((err as Error).message).not.toContain("0.0MB too much");
    }
  });
});

// --------------------------------------------------------------------------- //
// PDFs in the page pre-check
//
// An image is exactly 1 page; a PDF is however many it holds, and the client does
// not count a PDF's pages. Counting each PDF as *at least* 1 is a lower bound, but the lower
// bound is what catches the combinations that can never succeed.
// --------------------------------------------------------------------------- //
describe("PDFs in the page pre-check", () => {
  it("refuses a full page of images plus one PDF", () => {
    // The regression: a full job of images passed the check, and the PDF made it one
    // page more.
    expect(() => checkSubmission(1, MAX_PAGES_PER_JOB, 1)).toThrow(TooManySlidesError);
    try {
      checkSubmission(1, MAX_PAGES_PER_JOB, 1);
    } catch (err) {
      expect((err as TooManySlidesError).code).toBe("TOO_MANY_SLIDES");
      expect((err as Error).message).toContain(`at least ${MAX_PAGES_PER_JOB + 1}`);
    }
  });

  it("lets PDFs alone blow the page limit too", () => {
    expect(() => checkSubmission(1, 0, MAX_PAGES_PER_JOB + 1)).toThrow(TooManySlidesError);
  });

  it("passes images plus PDFs sitting exactly on the limit", () => {
    expect(() => checkSubmission(1, MAX_PAGES_PER_JOB - 1, 1)).not.toThrow();
  });

  it("defaults the PDF count to zero for an all-image submission", () => {
    expect(() => checkSubmission(1, MAX_PAGES_PER_JOB)).not.toThrow();
  });

  it("is a lower bound, not the server's verdict", () => {
    // One PDF counts as 1 page here even if it holds 500. This test exists to make
    // that limitation explicit rather than a surprise: passing locally does not
    // promise the server will accept it.
    expect(() => checkSubmission(1, 0, 1)).not.toThrow();
  });

  it("counts pages exactly in image batches, because PDFs never join them", () => {
    // planBatches does NOT need the lower-bound treatment: a PDF always takes a
    // batch of its own, so a batch being filled holds only images.
    const items = [
      ...Array.from({ length: MAX_PAGES_PER_JOB }, (_v, i) => img(`p${i}`)),
      pdf("doc.pdf"),
    ];
    const batches = planBatches(items);
    expect(batches.map((b) => b.length)).toEqual([MAX_PAGES_PER_JOB, 1]);
    expect(batches[0]!.every((item) => !item.isPdf)).toBe(true);
  });
});
