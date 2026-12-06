/**
 * Upload size limits and batch planning.
 *
 * The API caps the **file content of a single request** at 200MB. Going over that
 * is not a friendly failure: the check can only run after the whole body has been
 * received, and the network layer in front of the API gives up on an oversized
 * request before it ever gets there — so a client that sends too much sees the
 * connection die (a write timeout on a slow uplink, a broken pipe on a fast one)
 * with no error code and no explanation.
 *
 * The fix is to never send too much. These limits, the pre-flight checks, and
 * `planBatches` let a client know a submission is too big *before* opening a
 * connection, and split a large pile of files into submittable batches.
 *
 * There are three separate caps, and they fail in different ways: one file
 * (`MAX_IMAGE_FILE_BYTES` for an image, `MAX_PDF_FILE_BYTES` for a PDF), the file
 * content of one request (`MAX_UPLOAD_BYTES`), and pages per job
 * (`MAX_PAGES_PER_JOB`). `BATCH_TARGET_BYTES` is not a fourth cap — it
 * is how much `planBatches` puts in one batch, deliberately under the real one.
 */

import { InvalidFileError, PagesOutOfRangeError, TooManySlidesError } from "./errors.js";
import { normalizePages, parsePages, selectedPageCount } from "./pages.js";

/**
 * Server cap on **one image** file, measured as uploaded (after client-side
 * compression). An image over this is rejected with `INVALID_FILE` however it is
 * submitted, so no amount of batching helps. Keep in sync with the documented API
 * contract.
 */
export const MAX_IMAGE_FILE_BYTES = 35 * 1024 * 1024;

/**
 * Server cap on **one PDF**. As large as a whole request: a PDF may fill one on its
 * own. Keep in sync with the documented API contract.
 */
export const MAX_PDF_FILE_BYTES = 200 * 1024 * 1024;

/**
 * The per-file cap for images, kept under its old name. PDFs have their own, larger
 * cap — `MAX_PDF_FILE_BYTES`.
 */
export const MAX_FILE_BYTES = MAX_IMAGE_FILE_BYTES;

/**
 * Server cap on the **file content** of one request — boundaries, per-part headers
 * and filenames do not count towards it. Over this, the request is rejected
 * (413 `PAYLOAD_TOO_LARGE`) — or, further up, cut off outright before the server can
 * answer at all. Keep in sync with the documented API contract.
 */
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

/**
 * Byte budget for one auto-planned batch. **A splitting budget, not a cap** — the cap
 * is `MAX_UPLOAD_BYTES`, and `checkSubmission` compares against that exactly.
 *
 * Deliberately below the cap, and the asymmetry is the point: starting one more batch
 * costs nothing, while refusing a submission the server would have accepted is a bug in
 * the guard. Nothing here needs the headroom — the planner measures the exact bytes it
 * will send — so this is margin, not correction. **Do not turn it into a cap.**
 * `MAX_UPLOAD_BYTES` is file content only; the multipart framing around it does not
 * count against the published limit, and a pre-flight that "leaves room" for framing
 * just makes the documented maximum unreachable.
 */
export const BATCH_TARGET_BYTES = 180 * 1024 * 1024;

/**
 * Server cap on pages per job. An image is 1 page; a PDF counts as its own page
 * count. Keep in sync with the documented API contract.
 */
export const MAX_PAGES_PER_JOB = 100;

/**
 * One file to upload, with the size it will occupy in the request.
 *
 * `size` is the final file-content byte count on the wire. Images may have been
 * client-compressed already; PDFs retain their on-disk size.
 *
 * `isPdf` marks a PDF: its per-file cap is `MAX_PDF_FILE_BYTES`, and its page count
 * is unknown to the planner, so it is never mixed into a batch with others.
 */
export interface UploadItem {
  path: string;
  size: number;
  isPdf: boolean;
}

/** Format a byte count as MB, for human-readable error messages. */
export function formatBytes(size: number): string {
  // Stays honest below a megabyte. Rounding everything to MB makes a submission one
  // byte over the cap read as "200.0MB, over the 200.0MB limit (0.0MB too much)" — a
  // message that contradicts itself and looks like the check is broken.
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / (1024 * 1024)).toFixed(1)}MB`;
}

/** The per-file cap for one file: `MAX_PDF_FILE_BYTES` or `MAX_IMAGE_FILE_BYTES`. */
export function maxFileBytes(isPdf: boolean): number {
  return isPdf ? MAX_PDF_FILE_BYTES : MAX_IMAGE_FILE_BYTES;
}

/**
 * Throw if one file is over its per-file cap, whatever else it travels with.
 *
 * Separate from `checkSubmission` because it is a property of the file, not of
 * the request: a 40MB image fits under the 200MB request cap and would sail through
 * batch planning, then be rejected by the server every single time. Fail on it
 * locally instead of building a batch that can never succeed.
 *
 * @param path The file, named in the error so the caller knows which one.
 * @param size Its size as it will be uploaded — for an image, after compression.
 * @param isPdf Which cap applies: `MAX_PDF_FILE_BYTES` for a PDF,
 *   `MAX_IMAGE_FILE_BYTES` for an image. Left out, a path ending in `.pdf` is taken
 *   as a PDF.
 * @throws InvalidFileError Over the cap (`code: "INVALID_FILE"`, the same code the
 *   server would answer with).
 */
export function checkFileSize(path: string, size: number, isPdf?: boolean): void {
  const pdf = isPdf ?? path.toLowerCase().endsWith(".pdf");
  const limit = maxFileBytes(pdf);
  if (size > limit) {
    throw new InvalidFileError(
      `"${path}" is ${formatBytes(size)}, over the ${formatBytes(limit)} ` +
        `per-file limit for ${pdf ? "a PDF" : "an image"}; the server rejects such ` +
        `${pdf ? "a PDF" : "an image"} however it is submitted, so splitting into ` +
        "batches will not help",
      { code: "INVALID_FILE" },
    );
  }
}

/**
 * Throw if a submission cannot succeed, before any bytes go on the wire.
 *
 * **The page check is a lower bound, not the server's verdict.** An image is
 * exactly 1 page, but a PDF is however many pages it holds and the client does not
 * read PDFs to count them, so each one can only be counted as *at least* 1.
 * That is enough to catch the combinations that are certain to fail — 100 images
 * plus any PDF is at least 101 pages, so it never had a chance — but a submission
 * that passes here can still come back `TOO_MANY_SLIDES` from the server, because
 * a 30-page PDF counted as 1 here and as 30 there. Passing this check means "not
 * obviously doomed", not "will be accepted".
 *
 * @param totalBytes Sum of the file sizes that will be sent in this request.
 * @param imagePages Number of image files. Each is exactly 1 page.
 * @param pdfFiles Number of PDFs (or other files whose page count is unknown to
 *   the client). Each counts as at least 1 page.
 * @param pages The `pages` selection, if any. **With a selection, the page limit
 *   applies to the pages selected, not to the files** — 120 images with
 *   `pages: "1-10"` is a 10-page job, and a PDF may itself run past 100 pages. See
 *   `checkPageSelection`.
 * @throws TooManySlidesError The page count already exceeds what one job can hold.
 * @throws InvalidPagesError / PagesOutOfRangeError See `checkPageSelection`.
 * @throws InvalidFileError File content over the per-request cap
 *   (`code = "PAYLOAD_TOO_LARGE"`).
 */
export function checkSubmission(
  totalBytes: number,
  imagePages: number,
  pdfFiles = 0,
  pages?: string | null,
): void {
  checkSubmissionPages(imagePages, pdfFiles, pages);
  checkUploadBytes(totalBytes);
}

/** The page half of `checkSubmission`: everything but the byte total. */
export function checkSubmissionPages(
  imagePages: number,
  pdfFiles = 0,
  pages?: string | null,
): void {
  const minPages = imagePages + pdfFiles;
  if (normalizePages(pages) !== undefined) {
    // Without PDFs every page is an image and the total is exact; with any, it is
    // only known server-side.
    checkPageSelection(pages, pdfFiles ? undefined : imagePages);
  } else if (minPages > MAX_PAGES_PER_JOB) {
    const counted = pdfFiles
      ? `${imagePages} images plus ${pdfFiles} ${pdfFiles === 1 ? "PDF" : "PDFs"} ` +
        `(at least 1 page each) is at least ${minPages} pages`
      : `${imagePages} images is ${minPages} pages`;
    throw new TooManySlidesError(
      `${counted} in one submission, over the ${MAX_PAGES_PER_JOB}-page-per-job ` +
        "limit; use submitAll() or convertAll() to split them into jobs automatically",
      { code: "TOO_MANY_SLIDES" },
    );
  }
}

/**
 * Throw if a `pages` selection is certain to be refused.
 *
 * Only what is certain: the spelling, page 0, a page past `totalPages` when the total
 * is known (`undefined` when it is not — a PDF, or files behind `urls`), and more than
 * `MAX_PAGES_PER_JOB` distinct pages selected. That last one fails whatever the files
 * hold: either the pages exist and there are too many, or they do not. A blank or
 * absent selection selects nothing and passes.
 *
 * @throws InvalidPagesError The spelling is wrong (`INVALID_PAGES`).
 * @throws PagesOutOfRangeError Page 0, or past the known total (`PAGES_OUT_OF_RANGE`).
 * @throws TooManySlidesError More than `MAX_PAGES_PER_JOB` pages selected.
 */
export function checkPageSelection(pages: string | null | undefined, totalPages?: number): void {
  const selection = normalizePages(pages);
  if (selection === undefined) return;
  const ranges = parsePages(selection);
  if (totalPages !== undefined && Math.max(...ranges.map(([, end]) => end)) > totalPages) {
    throw new PagesOutOfRangeError(
      `pages ${JSON.stringify(selection)} goes past the end of the submission, which has ` +
        `${totalPages} ${totalPages === 1 ? "page" : "pages"}`,
      { code: "PAGES_OUT_OF_RANGE" },
    );
  }
  const selected = selectedPageCount(ranges);
  if (selected > MAX_PAGES_PER_JOB) {
    throw new TooManySlidesError(
      `pages ${JSON.stringify(selection)} selects ${selected} pages, over the ` +
        `${MAX_PAGES_PER_JOB}-page-per-job limit`,
      { code: "TOO_MANY_SLIDES" },
    );
  }
}

/** The byte half of `checkSubmission`: file content against `MAX_UPLOAD_BYTES`. */
export function checkUploadBytes(totalBytes: number): void {
  if (totalBytes > MAX_UPLOAD_BYTES) {
    throw new InvalidFileError(
      `these files add up to ${formatBytes(totalBytes)}, over the ` +
        `${formatBytes(MAX_UPLOAD_BYTES)} of file content one request may carry ` +
        `(${formatBytes(totalBytes - MAX_UPLOAD_BYTES)} too much). ` +
        "Send fewer files per call, or use submitAll() / convertAll() to split them " +
        "into batches automatically",
      { code: "PAYLOAD_TOO_LARGE" },
    );
  }
}

/**
 * Split files into batches that each fit in one submission.
 *
 * Pure function: no file system, no network. Same input, same output.
 *
 * Rules:
 * - a batch holds at most `BATCH_TARGET_BYTES` of file content;
 * - a batch holds at most `MAX_PAGES_PER_JOB` images. That count is exact, not a
 *   lower bound like `checkSubmission`'s: a PDF always flushes the current batch
 *   and takes one of its own, so a batch being filled here only ever holds images,
 *   and an image is always exactly 1 page;
 * - **every PDF gets a batch to itself.** The client does not read PDFs to count
 *   their pages, so it cannot know how many pages one holds. Mixed into
 *   a batch, an unknown page count could push the job over the page limit with no
 *   way to predict it. Alone, the job is exactly that one PDF and the server's own
 *   count decides;
 * - input order is preserved, so the same files always plan the same way.
 *
 * @throws InvalidFileError A single file is over its per-file cap
 *   (`MAX_IMAGE_FILE_BYTES` / `MAX_PDF_FILE_BYTES`). No batching can help — the
 *   server rejects that file however it is submitted.
 */
export function planBatches(items: Iterable<UploadItem>): UploadItem[][] {
  const batches: UploadItem[][] = [];
  let current: UploadItem[] = [];
  let currentBytes = 0;

  const flush = (): void => {
    if (current.length) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
  };

  for (const item of items) {
    // Checked first: a file over its per-file limit is unsubmittable, not merely
    // unbatchable.
    checkFileSize(item.path, item.size, item.isPdf);
    if (item.isPdf) {
      flush();
      batches.push([item]);
      continue;
    }
    // A file bigger than the batch target still gets uploaded — alone. The
    // `current.length` guard means we only start a new batch to make room, never
    // refuse to place an item.
    if (
      current.length &&
      (currentBytes + item.size > BATCH_TARGET_BYTES ||
        current.length + 1 > MAX_PAGES_PER_JOB)
    ) {
      flush();
    }
    current.push(item);
    currentBytes += item.size;
  }

  flush();
  return batches;
}
