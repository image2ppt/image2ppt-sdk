/** The image2ppt API client. */

import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { Readable } from "node:stream";
// Imported from `node:timers` rather than taken off the global, and that is
// load-bearing: the test suite spies on `globalThis.setTimeout` to assert on the
// delays this client *waits* for (retry backoff, poll intervals). The idle
// watchdog below is not one of those waits — it is an internal deadline that
// never sleeps the caller — so it must stay out of that reckoning.
import { clearTimeout as clearTimer, setTimeout as setTimer } from "node:timers";

import {
  APIConnectionError,
  APITimeoutError,
  IdempotencyKeyInProgressError,
  IdempotencyKeyMismatchError,
  Image2PPTError,
  Image2PPTTimeoutError,
  InvalidFileError,
  InvalidIdempotencyKeyError,
  InvalidParameterError,
  JobCancelledError,
  JobFailedError,
  MalformedResponseError,
  RateLimitedError,
  ServerError,
  TooManySlidesError,
  exceptionFor,
} from "./errors.js";
import { compressImageForUpload } from "./compress.js";
import type { CompressedImage } from "./compress.js";
import {
  MAX_IMAGE_FILE_BYTES,
  MAX_PAGES_PER_JOB,
  MAX_UPLOAD_BYTES,
  checkFileSize,
  checkPageSelection,
  checkSubmission,
  checkSubmissionPages,
  formatBytes,
  maxFileBytes,
  planBatches,
} from "./limits.js";
import type { UploadItem } from "./limits.js";
import { formatPages, isBlank, normalizePages, pagesPerFile, parsePages } from "./pages.js";
import { RENDERER_HINT, RenderablePdf, loadRenderer } from "./pdf-render.js";
import type { PdfRenderer } from "./pdf-render.js";
import type {
  Account,
  CancellationResult,
  ClientOptions,
  ConvertAllOptions,
  ConvertOptions,
  ListJobsOptions,
  SubmitAllOptions,
  SubmitOptions,
  WaitOptions,
} from "./types.js";
import { Job, JobList, parseCancellationResult, wholeNumber } from "./types.js";
import { VERSION } from "./version.js";

export const DEFAULT_BASE_URL = "https://image2ppt.com";

/**
 * Sent on every request so the service knows which client version made it.
 *
 * The whole header has to be exactly this string: appending another product token
 * means the request is no longer recognised as coming from an official SDK. It is
 * not part of authentication and never changes the outcome of a request. Built from
 * `VERSION`, which a test keeps in step with `package.json`.
 */
const USER_AGENT = `image2ppt-node/${VERSION}`;

/** Wait between rate-limited retries when the server sends no `Retry-After`. */
const RATE_LIMIT_FALLBACK_WAIT_MS = 5_000;

/**
 * Floor for a server-sent `Retry-After`, in seconds. `Retry-After: 0` is a legal
 * value meaning "retry now", and a proxy can even send a negative one; taken
 * literally either turns every retry loop in this client into a tight loop that
 * re-sends the same multipart body as fast as the link allows — for up to
 * `rateLimitMaxWaitMs`, with tens of megabytes of files on each pass. A floor makes
 * a retry a retry instead of a flood, and costs nothing when the server means it.
 */
const MIN_RETRY_AFTER_SECONDS = 1;

/**
 * Waits before resending a submission whose outcome is unknown — a dropped
 * connection, a timeout, a 5xx. One entry per extra attempt, so two retries.
 *
 * Resending is safe only because every attempt carries the same `Idempotency-Key`:
 * if an earlier attempt did create the job, the service answers with that job
 * instead of creating a second one. The count stays small because each attempt can
 * re-upload up to 200MB.
 */
const SUBMIT_RETRY_DELAYS_MS = [1_000, 2_000];

/**
 * Bounds on waiting out an earlier attempt with the same key that the service may
 * still be working on (typically one this client gave up on after its idle
 * timeout): `IDEMPOTENCY_KEY_IN_PROGRESS`, and a 429 to a resend — see
 * `#submitWithKey`. Bounded by attempts as well as time for the reason
 * `MAX_BATCH_ATTEMPTS` gives: every attempt re-sends the whole body. So the waits are
 * few and long rather than many and short: each one is at least
 * `IN_PROGRESS_MIN_WAIT_MS` (longer when `Retry-After` asks for it), which lets the 9
 * waits between 10 attempts span the whole `IN_PROGRESS_MAX_WAIT_MS`. The up to 2
 * resends after a dropped connection, a timeout or a 5xx (`SUBMIT_RETRY_DELAYS_MS`)
 * are counted separately, so one call sends its request at most 12 times.
 *
 * This waiting is not taken from `rateLimitMaxWaitMs`: it is what keeps a resend from
 * turning into a second job, so it is not cut short by a budget meant for ordinary
 * rate limits.
 */
const IN_PROGRESS_MAX_ATTEMPTS = 10;
const IN_PROGRESS_MAX_WAIT_MS = 900_000;
const IN_PROGRESS_MIN_WAIT_MS = IN_PROGRESS_MAX_WAIT_MS / (IN_PROGRESS_MAX_ATTEMPTS - 1);

/**
 * 429s that answered a resend and were not waited out: an earlier attempt may have
 * created the job, so `#submitBatch` must not treat them as "nothing was taken".
 */
const AFTER_RESEND = new WeakSet<RateLimitedError>();

/**
 * Floor for how long a submission waits for its answer once the whole request has
 * been sent. Nothing moves on the connection while the service works, and it may
 * work for minutes before it answers: a submission by URL downloads every link
 * first, and the answer to a large upload can take minutes too. The client's usual
 * 60 would give up on requests that are going fine. While the body
 * is still being sent, `timeoutMs` alone applies, so a stalled upload is still
 * noticed quickly.
 */
export const SUBMIT_ANSWER_MIN_TIMEOUT_MS = 900_000;

/** Most links one submission by URL may carry. */
const MAX_URLS = 100;

/** What `Idempotency-Key` may contain: 1–255 printable ASCII characters. */
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;

/** The caller's key, checked, or a fresh random one when they gave none. */
function resolveIdempotencyKey(key: unknown): string {
  if (key === undefined || key === null) return randomUUID();
  if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) {
    throw new InvalidIdempotencyKeyError(
      "idempotencyKey must be 1-255 printable ASCII characters (no spaces)",
      { code: "INVALID_IDEMPOTENCY_KEY" },
    );
  }
  return key;
}

/**
 * `value` as an array of strings, refusing a bare string.
 *
 * A string is iterable, so `submit("deck.pdf")` from plain JavaScript would
 * otherwise be read as one file per character.
 */
/**
 * Refuse a file named as a PDF that is over the image cap but is not a PDF.
 *
 * Only a PDF may be larger than `MAX_IMAGE_FILE_BYTES`, and the service tells a PDF
 * by its first bytes, not by its name: a file over that size that does not start with
 * `%PDF-` is rejected however it is submitted. Checked here, before any of it is
 * uploaded — or, in `submitAll`, before earlier batches become jobs.
 */
async function checkPdfHeader(path: string, size: number): Promise<void> {
  const head = Buffer.alloc(5);
  const handle = await open(path, "r");
  let read: number;
  try {
    ({ bytesRead: read } = await handle.read(head, 0, 5, 0));
  } finally {
    await handle.close();
  }
  if (read < 5 || head.toString("latin1") !== "%PDF-") {
    throw new InvalidFileError(
      `"${path}" is ${formatBytes(size)} and named as a PDF, but it does not start ` +
        `with "%PDF-", so it is not one; only a PDF may be over the ` +
        `${formatBytes(MAX_IMAGE_FILE_BYTES)} per-file limit, and the server rejects ` +
        "this file however it is submitted. Nothing was uploaded",
      { code: "INVALID_FILE" },
    );
  }
}

/** How long to wait before retrying a 429: `Retry-After`, else a fixed wait. */
function rateLimitDelayMs(err: RateLimitedError): number {
  return err.retryAfter != null ? err.retryAfter * 1000 : RATE_LIMIT_FALLBACK_WAIT_MS;
}

function stringList(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${name} must be an array of strings, not ${typeof value}`);
  }
  for (const item of value) {
    if (typeof item !== "string") {
      throw new TypeError(`${name} must hold strings, not ${typeof item}`);
    }
  }
  return value as string[];
}

/**
 * The optional fields both kinds of submission carry, leaving out unset ones.
 *
 * An empty or all-whitespace `pages` or `callbackUrl` means "not given" to the
 * service, so it is not sent at all.
 */
function submissionFields(options: SubmitOptions): Record<string, string> {
  const { callbackUrl } = options;
  if (callbackUrl != null && typeof callbackUrl !== "string") {
    throw new TypeError(`callbackUrl must be a string, not ${typeof callbackUrl}`);
  }
  const fields: Record<string, string> = {};
  if (options.name != null) {
    if (typeof options.name !== "string") {
      throw new TypeError(`name must be a string, not ${typeof options.name}`);
    }
    fields.name = options.name;
  }
  if (options.locale != null) fields.locale = options.locale;
  if (options.aspectRatio != null) fields.aspectRatio = options.aspectRatio;
  const selection = normalizePages(options.pages);
  if (selection !== undefined) fields.pages = selection;
  if (callbackUrl != null && !isBlank(callbackUrl)) fields.callbackUrl = callbackUrl;
  return fields;
}

/** Whether a header value says `true`, ignoring case and surrounding space. */
function headerIsTrue(value: string | null): boolean {
  return (value ?? "").trim().toLowerCase() === "true";
}

/** How many images are read and re-encoded at the same time. See `#prepareFiles`. */
const PREPARE_CONCURRENCY = 4;

/**
 * How much of an upload body is handed to the runtime at a time.
 *
 * This is what makes `timeoutMs` mean what it says on the upload side. Progress is
 * reported once per piece, so a piece is also the longest an upload can go without
 * reporting any — and while a piece is being written to the socket, a slow link
 * says nothing at all. A whole image handed over in one go therefore looked idle
 * for the entire time it was being sent, and a healthy-but-slow upload was cut off
 * mid-transfer. 64KiB is the size a file is read from disk in, so every part of a
 * body now moves in the same units, whether it was buffered in memory or streamed.
 */
const UPLOAD_SLICE_BYTES = 64 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
};

/** Formats that count as exactly one page each. Anything else (PDF) is unknown. */
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** A file resolved to the exact bytes and metadata that will go on the wire. */
interface PreparedFile {
  path: string;
  name: string;
  mime: string;
  /** Images are already compressed in memory. PDFs are streamed from `path`. */
  buffer?: Buffer;
  size: number;
  isImage: boolean;
  /**
   * Set on an image rendered from a PDF too large to send: the page (counted from 1)
   * of the PDF at `path` that it shows.
   */
  pdfPage?: number;
}

/**
 * One file of a submission while PDFs are being rendered; see
 * `Image2PPTClient.#renderUntilItFits`.
 */
interface Slot {
  /** What goes on the wire for it: the file, or once rendered its page images. */
  files: PreparedFile[];
  /** How many pages that is. */
  pages: number;
  /** Which of them are selected, counted from 1. */
  selected: number[];
  /** Its position in the submission as given. */
  index: number;
}

/** Whether every file is within its per-file cap and the total within the request cap. */
function fits(files: PreparedFile[]): boolean {
  return (
    files.every((file) => file.size <= maxFileBytes(!file.isImage)) &&
    files.reduce((total, file) => total + file.size, 0) <= MAX_UPLOAD_BYTES
  );
}

/** The same size error, plus how the optional renderer would have avoided it. */
function withRendererHint(err: unknown): unknown {
  if (!(err instanceof InvalidFileError)) return err;
  return new InvalidFileError(`${err.message}. ${RENDERER_HINT}`, { code: err.code });
}

interface PreparedUploadItem extends UploadItem {
  file: PreparedFile;
}

type RequestBody = NonNullable<RequestInit["body"]>;

function multipartFilename(name: string): string {
  // A filename is multipart header data, not an arbitrary byte channel. Percent-encode
  // the three characters that could break out of the quoted string, which is exactly
  // what Node's built-in FormData did before this client assembled the body itself.
  // Backslash-escaping instead would be ambiguous: a filename may legally contain a
  // backslash, and a parser that un-escapes would then swallow the closing quote.
  return name.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");
}

/** `actual` below zero means the file could no longer be read at all. */
function fileChanged(path: string, measured: number, actual: number): Image2PPTError {
  return new Image2PPTError(
    `"${path}" changed while it was being uploaded: ${measured} bytes when it was ` +
      `measured, ${actual < 0 ? "unreadable" : `${actual} bytes`} now`,
    { code: "FILE_CHANGED" },
  );
}

/**
 * Aborts a request that has gone `timeoutMs` with **no data moving** either way.
 *
 * `timeoutMs` used to bound the whole request, which meant a 40MB upload or a
 * large PPTX download was killed at 60 seconds however healthy it was — a
 * progressing transfer punished for being big. It is an idle timeout instead:
 * `kick()` is called as each chunk of the request body is produced and as each
 * chunk of the response arrives, and only a real stall reaches the deadline. That
 * is what the Python client's read timeout has always meant, so the two now agree.
 *
 * A request that never gets a response at all is still covered: the clock starts
 * when the watchdog is built and nothing kicks it.
 *
 * A request can have a longer budget for one stretch: from the moment its whole body
 * has been handed over (`bodySent()`) until the answer arrives (`answered()`). That
 * is the wait for the service to do its work — a submission is quiet then by design
 * — and it is the only stretch that budget covers. Before it, a stalled upload is
 * caught on `timeoutMs`; after it, a stalled download is too.
 *
 * The abort reason is an `APITimeoutError` rather than a bare signal, and that is
 * deliberate. `fetch` rejects with whatever the signal was aborted with, and the
 * multipart body's own errors only reach the caller if they are `Image2PPTError`s
 * — anything else degrades into an opaque `TypeError: fetch failed` on the way
 * out, whichever end of the request it came from.
 */
class IdleWatchdog {
  readonly #controller = new AbortController();
  readonly #timeoutMs: number;
  readonly #answerTimeoutMs: number;
  readonly #describe: (ms: number, waitingForAnswer: boolean) => string;
  #currentMs: number;
  #timer: ReturnType<typeof setTimer> | undefined;
  #stopped = false;

  constructor(
    timeoutMs: number,
    describe: (ms: number, waitingForAnswer: boolean) => string,
    answerTimeoutMs = timeoutMs,
  ) {
    this.#timeoutMs = timeoutMs;
    this.#answerTimeoutMs = Math.max(timeoutMs, answerTimeoutMs);
    this.#currentMs = timeoutMs;
    this.#describe = describe;
    this.kick();
  }

  /** The whole request body is out: wait for the answer on the answer budget. */
  bodySent(): void {
    this.#currentMs = this.#answerTimeoutMs;
    this.kick();
  }

  /** The answer arrived: back to the ordinary budget, with the clock started over. */
  answered(): void {
    this.#currentMs = this.#timeoutMs;
    this.kick();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Data moved: start the clock over. */
  kick(): void {
    if (this.#stopped) return;
    if (this.#timer !== undefined) clearTimer(this.#timer);
    const ms = this.#currentMs;
    const waitingForAnswer = ms !== this.#timeoutMs;
    this.#timer = setTimer(() => {
      this.#stopped = true;
      this.#controller.abort(new APITimeoutError(this.#describe(ms, waitingForAnswer)));
    }, ms);
    // The watchdog must never be the reason a process stays alive: a caller who
    // has stopped awaiting this request should not be held open by its timer.
    this.#timer.unref?.();
  }

  /** The exchange is over — release the timer. Safe to call more than once. */
  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) clearTimer(this.#timer);
    this.#timer = undefined;
  }
}

function buildMultipart(
  files: PreparedFile[],
  formFields: Record<string, string>,
  onChunk: () => void,
  onEnd: () => void,
): {
  body: RequestBody;
  contentType: string;
  contentLength: number;
} {
  const boundary = `----image2ppt-${randomUUID()}`;
  const chunk = (value: string): Buffer => Buffer.from(value, "utf8");
  const fileHeader = (file: PreparedFile): string =>
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="files"; filename="${multipartFilename(file.name)}"\r\n` +
    `Content-Type: ${file.mime}\r\n\r\n`;
  const field = (name: string, value: string): string =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const trailer = `--${boundary}--\r\n`;

  const fields = Object.entries(formFields).map(([name, value]) => field(name, value));

  // The body streams, but its length is known before the first byte goes out: image
  // payloads are already in memory, a PDF's size was measured while preparing it, and
  // every delimiter is a fixed string. Sending `Content-Length` rather than letting
  // the request go out chunked is what lets an oversized submission be refused up
  // front instead of after tens of megabytes have already crossed the wire.
  const contentLength =
    files.reduce(
      (total, file) => total + Buffer.byteLength(fileHeader(file), "utf8") + file.size + 2,
      0,
    ) +
    fields.reduce((total, value) => total + Buffer.byteLength(value, "utf8"), 0) +
    Buffer.byteLength(trailer, "utf8");

  async function* chunks(): AsyncGenerator<Buffer> {
    // Every yield goes through here so the idle watchdog sees the upload moving.
    // A body that stops being produced — or that the connection stops accepting —
    // stops kicking, which is exactly when the request should be given up on.
    const moving = (part: Buffer): Buffer => {
      onChunk();
      return part;
    };
    for (const file of files) {
      yield moving(chunk(fileHeader(file)));
      if (file.buffer !== undefined) {
        // Sliced rather than handed over whole, so an image reports progress as it
        // goes out instead of once before it starts. `subarray` is a view, not a
        // copy: the same bytes go on the wire and `Content-Length` is untouched.
        for (let at = 0; at < file.buffer.byteLength; at += UPLOAD_SLICE_BYTES) {
          yield moving(file.buffer.subarray(at, at + UPLOAD_SLICE_BYTES));
        }
      } else if (file.size > 0) {
        // PDFs are intentionally never buffered: retries create a fresh stream from
        // disk while images retain their already-compressed payload. The read is
        // capped at the size measured while preparing the file and then checked
        // against it, because that size is what `Content-Length` and the pre-flight
        // limits were both computed from. A document rewritten underneath us has to
        // fail here rather than send a body that contradicts its own header.
        let sent = 0;
        for await (const part of createReadStream(file.path, {
          end: file.size - 1,
          highWaterMark: UPLOAD_SLICE_BYTES,
        })) {
          sent += (part as Buffer).byteLength;
          yield moving(Buffer.from(part));
        }
        // A file that shrank comes up short right here. One that grew would have been
        // cut off at the cap instead — the byte count still matches, so the size on
        // disk has to be checked once more to catch it. Either way the caller must
        // hear about it: a truncated document is a deck they paid credits for and
        // cannot use.
        if (sent !== file.size) throw fileChanged(file.path, file.size, sent);
        // Deleted mid-upload counts as changed too — a raw ENOENT here would escape
        // the unwrap in `#request` and reach the caller as a bare "fetch failed".
        const sizeAfter = await stat(file.path).then(
          (stats) => stats.size,
          () => -1,
        );
        if (sizeAfter !== file.size) throw fileChanged(file.path, file.size, sizeAfter);
      }
      yield moving(chunk("\r\n"));
    }
    for (const value of fields) yield moving(chunk(value));
    // The last piece: once it is handed over, what is left is the service's answer.
    onEnd();
    yield chunk(trailer);
  }
  const source = Readable.from(chunks());
  // The body can refuse to finish — a file rewritten underneath the upload. That
  // error reaches the caller through `fetch`, which rejects with it as the `cause`.
  // The stream reports it a second time on its own, though, and an error event with
  // no listener is an unhandled rejection: on a default Node setup that takes the
  // caller's whole process down over a failure the SDK is already reporting properly.
  source.on("error", () => {});
  return {
    body: Readable.toWeb(source) as unknown as RequestBody,
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength,
  };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The real reason behind an opaque transport error.
 *
 * undici reports every connection failure — refused, reset, DNS, TLS — as the same
 * `TypeError: fetch failed`, and puts what actually happened in `cause`. On its own
 * the top-level message tells a caller nothing, so the chain is walked and the
 * innermost description is what gets reported.
 */
function describeCause(err: unknown): string {
  const seen = new Set<unknown>();
  let current = err;
  let described = String(err);
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    described = current.message || described;
    if (current.cause === undefined) break;
    current = current.cause;
  }
  return described;
}

/** A download that stopped arriving. Never a verdict on the file already written. */
function downloadCutOff(err: unknown, jobId: string): Error {
  // The watchdog's own abort is already the error worth reporting.
  if (err instanceof Image2PPTError) return err;
  return new APIConnectionError(
    `download of job ${jobId} was cut off: ${describeCause(err)}`,
    { cause: err },
  );
}

/**
 * The response body, reporting progress and owning its failures.
 *
 * A download can fail at either end, and the two call for opposite answers: a body
 * that stopped arriving is worth another try, a disk that is full or unwritable is
 * not. So the two must never be told apart by guessing — which is what the
 * `pipeline` this replaced forced on the client. `pipeline` ties its ends together
 * by design, destroying the source with whatever the destination raised, so the
 * listener watching for a dropped connection was handed the disk's error and
 * wrapped it as a transport failure. Ordering could not break the tie either:
 * which end reports first differs across the Node versions this package supports,
 * and getting off that dependency was the point of the fix before this one.
 *
 * Wrapping the read side *here*, and letting `writeFile` own the write side, keeps
 * them apart by construction. Whatever the body throws becomes an
 * `APIConnectionError` — a body consumed outside the `fetch` call has nothing else
 * to wrap it. The disk's own error is never seen by this function at all, so it
 * reaches the caller as it happened: `ENOSPC`, `EACCES`, `ENOENT`, naming the
 * problem they have to go and fix. None of this SDK's errors would say anything
 * truer than the operating system already did. The Python client has always ended
 * up in the same place, though not by this route: its write sits *inside* the
 * transport wrapper, and the disk still gets through because that wrapper only
 * catches `requests` exceptions and an `OSError` is not one. Worth knowing before
 * widening what it catches to keep the two "in sync" — that would undo there
 * exactly what this function is here to do.
 *
 * `onChunk` is the idle watchdog's per-chunk signal, which is what lets a
 * slow-but-moving download run as long as it needs to. A *stalled* disk is still
 * not told apart from a stalled connection, the same as before this rewrite: the
 * watchdog is only kicked when a body chunk is read, and the write is awaited
 * before the next one is pulled, so a destination that has stopped accepting bytes
 * without failing eventually trips the idle timeout and the message talks about the
 * request rather than the disk. Rare, and the transfer really has stopped either
 * way, but the reason it names may be the wrong one.
 */
async function* readingBody(
  body: AsyncIterable<Uint8Array>,
  jobId: string,
  onChunk: () => void,
): AsyncGenerator<Uint8Array> {
  try {
    for await (const chunk of body) {
      onChunk();
      yield chunk;
    }
  } catch (err) {
    throw downloadCutOff(err, jobId);
  }
}

/**
 * MIME type for a supported extension; refuse anything else locally.
 *
 * `MIME_BY_EXT` is what the API accepts. Falling back to a generic type meant a
 * `.txt` or `.docx` was treated as PDF-like, given a batch of its own and uploaded,
 * only to come back `INVALID_FILE` — and in `submitAll` the batches ahead of it were
 * already jobs with credits reserved. The supported set is known locally, so this is
 * a failure that can cost nothing.
 *
 * The trade-off is deliberate: a format the service starts accepting is refused here
 * until this list is updated and released.
 */
function guessMime(name: string): string {
  const mime = MIME_BY_EXT[extname(name).toLowerCase()];
  if (mime === undefined) {
    throw new InvalidFileError(
      `"${name}" is not a supported file type; this client accepts ` +
        `${Object.keys(MIME_BY_EXT).sort().join(", ")}. Nothing was uploaded`,
      { code: "INVALID_FILE" },
    );
  }
  return mime;
}

function isImageMime(mime: string): boolean {
  return IMAGE_MIMES.has(mime);
}

/**
 * Create `destDir` if needed and prove a file can actually be written in it.
 *
 * Creating the directory is not enough on its own: when it already exists, a
 * recursive `mkdir` succeeds no matter what the permissions are, so a read-only
 * destination sails through and only fails later — after the jobs exist and the
 * credits are spent.
 *
 * The proof is an actual file rather than a permission-bit check. Permission bits
 * get it wrong in exactly the environments that need the answer: they ignore
 * read-only mounts and ACLs, and running as root they report writable for
 * directories nothing can be written to. Creating a real file is the same
 * operation `download` will do a few seconds later, so it is the same answer.
 *
 * The probe has a random name and is opened with the `wx` flag, which fails if
 * anything is already there. A predictable name opened for writing would follow —
 * and truncate — whatever already sits at that path, including a symlink someone
 * left in a shared output directory. Only the entry this call actually created is
 * removed afterwards.
 */
async function ensureWritableDir(destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const probe = join(destDir, `.image2ppt-write-test-${randomUUID()}`);
  try {
    await writeFile(probe, "", { flag: "wx" });
  } catch (err) {
    throw new Error(
      `cannot write to destDir "${destDir}" (${(err as NodeJS.ErrnoException).code ?? err}); ` +
        "nothing was submitted",
      { cause: err },
    );
  }
  // Only reached when this call created it.
  await rm(probe, { force: true }).catch(() => undefined);
}

/**
 * Milliseconds left for waiting out rate limits — spent only by actual waiting.
 *
 * A wall-clock deadline fixed at the start of the call would be eaten by the uploads
 * themselves: a large pile on a slow uplink can burn the whole allowance before the
 * first 429 even arrives, and then `rateLimitMaxWaitMs` quietly means "do not wait at
 * all" — with the cutoff depending on link speed rather than on anything the caller
 * chose. The option promises time spent waiting, so only waiting takes from it.
 */
class WaitBudget {
  #remainingMs: number;

  constructor(remainingMs: number) {
    this.#remainingMs = remainingMs;
  }

  /** Wait `ms` if the budget covers it; resolve false if it does not. */
  async spend(ms: number): Promise<boolean> {
    if (ms > this.#remainingMs) return false;
    await sleep(ms);
    this.#remainingMs -= ms;
    return true;
  }
}

/**
 * Record the jobs created so far on an error escaping a batch call.
 *
 * Every `Image2PPTError` declares `submittedJobs`; this also reaches the rarer
 * non-SDK escape (an exhausted network error), so the caller never has to know
 * which kind they caught to find out what they already paid for.
 */
function attachSubmittedJobs(err: unknown, jobs: Job[]): void {
  if (typeof err === "object" && err !== null) {
    (err as { submittedJobs?: Job[] }).submittedJobs = [...jobs];
  }
}

/**
 * Client for the image2ppt API. Server-side only — keep your key off the browser.
 *
 * ```ts
 * const client = new Image2PPTClient({ apiKey: "i2p_live_..." });
 * const job = await client.convert(["slide.png", "report.pdf"], "out.pptx");
 * ```
 */
export class Image2PPTClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly rateLimitMaxWaitMs: number;
  readonly warnOnDeprecated: boolean;
  /**
   * `Accept-Language` sent on every request, or undefined to send none.
   *
   * Sets the language of the service's error **messages** only — not the language
   * of the deck, which is `SubmitOptions.locale`.
   */
  readonly acceptLanguage?: string;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  #deprecationWarned = false;

  constructor(options: ClientOptions) {
    if (!options?.apiKey) {
      throw new Error("apiKey is required");
    }
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.rateLimitMaxWaitMs = Math.max(0, options.rateLimitMaxWaitMs ?? 1_800_000);
    this.warnOnDeprecated = options.warnOnDeprecated !== false;
    this.acceptLanguage = options.acceptLanguage;
    this.#apiKey = options.apiKey;
    const impl = options.fetch ?? globalThis.fetch;
    if (!impl) {
      throw new Error("no global fetch found; pass options.fetch (Node 18+ has one)");
    }
    this.#fetch = impl;
  }

  /**
   * Submit a batch of files and create a conversion job.
   *
   * Checked locally before anything is uploaded: the files must add up to at most
   * 200MB and at most 100 pages (the pages *selected*, when `pages` is given), and
   * `pages` must be spelled correctly. Over a limit this throws without opening a
   * connection — going over the size cap on the wire does not come back as a clean
   * error, it comes back as a dead connection.
   *
   * **A PDF too large to send** — over its 200MB cap, or pushing the request past
   * 200MB — is rendered into page images on the client, if the optional renderer is
   * installed (`npm install @hyzyla/pdfium@2`), and the images are sent instead. Only
   * as many PDFs as it takes, largest first; a PDF that fits is always sent as it
   * is. With `pages`, only the selected pages are rendered, and the selection is
   * applied here rather than sent as given. Without the renderer, such a submission
   * is refused locally, as before.
   *
   * **Every submission carries an `Idempotency-Key`**, and that is what makes a
   * failed one safe to resend: if an earlier attempt did create the job, the service
   * hands that job back (`job.replayed` is true) instead of creating and charging for
   * a second one. So this call resends by itself, always with the same key, when the
   * outcome is unknown — a dropped connection, an idle timeout, or a 5xx (up to 2
   * more attempts, 1s and 2s apart) — and waits out `IDEMPOTENCY_KEY_IN_PROGRESS`, an
   * earlier attempt the service is still working on (up to 10 such answers / 900
   * seconds, at least 100 seconds apart, since every attempt sends the files again;
   * the 2 resends above are counted separately, so the request goes out at most 12
   * times). A 429 to the first attempt is not retried here — with a new key nothing
   * was created, and `submitAll` waits those out. A 429 to a resend is waited out the
   * same way as `IDEMPOTENCY_KEY_IN_PROGRESS`, because an earlier attempt may already
   * have created the job; if that runs out, the `RateLimitedError` says so. Neither
   * wait is taken from `rateLimitMaxWaitMs`: it guards against a second job, not
   * against rate limits.
   *
   * If it still fails, the key is on the error as `err.idempotencyKey`. Calling
   * `submit` again with that key and the same files and options is safe for 24
   * hours; calling it without the key may create a second job.
   *
   * @param paths Local file paths (one or more). png/jpeg/webp/gif/pdf: each image
   *   ≤ 35MB (after compression), each PDF ≤ 200MB, and ≤ 200MB of file content per
   *   request. An image is 1 page, a PDF is its page count; the total must be ≤ 100
   *   pages. For more files than one request can hold, use `submitAll` /
   *   `convertAll`.
   * @returns A `Job` with status `pending` (for a replay: the job's current status),
   *   plus `slideCount` and `creditsReserved`.
   * @throws InvalidFileError Including the local `PAYLOAD_TOO_LARGE` pre-flight failure.
   * @throws InvalidPagesError / PagesOutOfRangeError / TooManySlidesError A selection
   *   that is certain to be refused, before anything is sent.
   * @throws IdempotencyKeyMismatchError The key was used for a different request.
   * @throws RateLimitedError Rate limited. After a resend, an earlier attempt may have
   *   created the job: resend with `err.idempotencyKey`.
   * @throws APIConnectionError / ServerError / IdempotencyKeyInProgressError Once the
   *   retries above run out.
   */
  async submit(paths: string[], options: SubmitOptions = {}): Promise<Job> {
    const list = stringList(paths, "paths");
    if (!list.length) {
      throw new Error("at least one file is required");
    }
    const key = resolveIdempotencyKey(options.idempotencyKey);
    const fields = submissionFields(options);
    // The spelling needs no files: refuse a typo before compressing anything. Range
    // and count wait for the page total, so the error is the one the service would
    // give.
    if (fields.pages !== undefined) parsePages(fields.pages);
    const { files, pages } = await this.#fitSubmission(
      await this.#prepareFiles(list),
      fields.pages,
    );
    if (pages === undefined) delete fields.pages;
    else fields.pages = pages;
    return this.#submitWithKey(() => this.#postFiles(files, fields, key), key);
  }

  /**
   * Create a conversion job from files the service downloads itself.
   *
   * Instead of uploading, hand over `https` links; the service fetches them in order
   * and converts them as one deck. The downloaded files are held to the same limits
   * as uploads (35MB an image, 200MB a PDF, 200MB together, 100 pages). File types
   * are judged by
   * content, not by the link or its `Content-Type`.
   *
   * Downloading takes time — up to 120 seconds a link and 300 for the request — so
   * this call waits at least 900 seconds for an answer, whatever the client's
   * `timeoutMs`. Retries and `idempotencyKey` work exactly as in `submit`. Only one
   * submission by URL per account can be in flight at a time; another gets a
   * `RateLimitedError`.
   *
   * @param urls 1–100 `https` links. Each must resolve to a public address.
   * @param options As `submit`. With links the page total is not known here, so
   *   `pages` is only checked for spelling and for selecting more than 100 pages.
   * @throws InvalidUrlError A link was refused before downloading.
   * @throws UrlFetchFailedError A download failed; may be temporary. For these two —
   *   and `InvalidFileError` about a downloaded file — `err.index` says which link,
   *   counting from 0.
   * @throws InvalidParameterError More than 100 links, thrown locally.
   */
  async submitUrls(urls: string[], options: SubmitOptions = {}): Promise<Job> {
    const list = stringList(urls, "urls");
    if (!list.length) {
      throw new Error("at least one URL is required");
    }
    if (list.length > MAX_URLS) {
      throw new InvalidParameterError(
        `${list.length} URLs in one submission, over the ${MAX_URLS} allowed`,
        { code: "INVALID_PARAMETER" },
      );
    }
    const key = resolveIdempotencyKey(options.idempotencyKey);
    const fields = submissionFields(options);
    checkPageSelection(fields.pages);
    const body = Buffer.from(JSON.stringify({ urls: list, ...fields }), "utf8");
    return this.#submitWithKey(
      () =>
        this.#request("POST", "/api/v1/jobs", {
          body: () => ({
            body,
            contentType: "application/json",
            contentLength: body.byteLength,
          }),
          headers: { "Idempotency-Key": key },
          answerTimeoutMs: SUBMIT_ANSWER_MIN_TIMEOUT_MS,
          consume: (res) => this.#parseSubmission(res),
        }),
      key,
    );
  }

  /**
   * Split files into submittable batches and create **one job per batch**.
   *
   * For a pile of files too big or too numerous for a single request. Batching
   * rules live in `planBatches`: at most 180MB of file content and at most 100
   * images per batch, and every PDF in a batch of its own (the client does not count
   * a PDF's pages, so only the server knows them). Input order is preserved.
   *
   * A PDF over its 200MB cap is rendered into page images when the optional renderer
   * is installed (`npm install @hyzyla/pdfium@2`); those pages are then batched like
   * any other images. Without the renderer it is refused before anything is
   * submitted.
   *
   * **Each returned job produces its own PPTX.** There is no server-side merge —
   * N batches means N decks. If you need exactly one deck, keep the submission
   * inside one request's limits and use `convert`.
   *
   * **Rate limits are waited out, not thrown.** A pile big enough to need
   * batching is a pile big enough to hit the account's per-minute page quota (and
   * its cap on concurrently active jobs). Both arrive as a 429 with a
   * `Retry-After`, and both are handled the same way: sleep that long, then try
   * the same batch again. Waiting is the normal path here. Total waiting is capped
   * by the client's `rateLimitMaxWaitMs`.
   *
   * **Each batch is its own submission with its own `Idempotency-Key`**, and is
   * retried exactly as `submit` retries — plus the 429s above, with the same key.
   * There is no `pages` or `idempotencyKey` option here: page numbers run across one
   * submission and a key names one job, so neither can span several batches. Submit
   * batches yourself with `submit` if you need them.
   *
   * **If it does give up, the jobs already created are handed back on the error**,
   * in `err.submittedJobs`. Those jobs are running on the server with credits
   * already reserved — they are not lost and not refunded. Wait on them or fetch
   * them later; do not resubmit those files.
   *
   * @returns One pending `Job` per batch, in batch order.
   * @throws InvalidFileError A single file is over its per-file limit (35MB for an
   *   image; 200MB for a PDF, unless the optional renderer is installed), so no
   *   batching can carry it.
   * @throws RateLimitedError Still rate limited after `rateLimitMaxWaitMs` — or, when its
   *   message says so, after a resend whose earlier attempt may have created the job
   *   (see `submit`).
   */
  async submitAll(paths: string[], options: SubmitAllOptions = {}): Promise<Job[]> {
    const list = stringList(paths, "paths");
    if (!list.length) {
      throw new Error("at least one file is required");
    }
    const fields = batchFields(options);
    const files = await this.#expandOversizedPdfs(await this.#prepareFiles(list));
    const batches = planBatches(
      files.map((file): PreparedUploadItem => ({
        path: file.path,
        size: file.size,
        isPdf: !file.isImage,
        file,
      })),
    );
    const budget = new WaitBudget(this.rateLimitMaxWaitMs);
    const jobs: Job[] = [];
    for (const batch of batches) {
      try {
        const batchFiles = await this.#renderBatch(
          batch.map((item) => (item as PreparedUploadItem).file),
        );
        // Checked again: a page rendered again for sending could come out larger
        // than planned, and an oversized request is cut off, not answered.
        checkPrepared(batchFiles, undefined);
        jobs.push(await this.#submitBatch(batchFiles, fields, budget));
      } catch (err) {
        // Whatever went wrong, the earlier batches are already jobs on the server
        // with credits reserved. Losing the ids would mean the caller paid for
        // work they can never collect.
        attachSubmittedJobs(err, jobs);
        throw err;
      }
    }
    return jobs;
  }

  /** Fetch the current job state as a `Job` snapshot. Throws JobNotFoundError. */
  async getJob(jobId: string): Promise<Job> {
    return Job.fromJson(
      await this.#request("GET", `/api/v1/jobs/${encodeURIComponent(jobId)}`, {
        consume: (res) => this.#parseJson(res),
      }),
    );
  }

  /**
   * Request graceful cancellation of a conversion job.
   *
   * Pages already running finish and remain in the deliverable; pages that have
   * not started are skipped and refunded. **A page being dispatched at the very
   * moment the request arrives may still run to completion and be billed.**
   * Repeating the call is safe. When `finalizing` is true, keep polling with
   * `getJob` until the job is terminal.
   *
   * @throws JobAlreadyFinishedError The job already finished, **or is past the
   *   point where cancelling could change the outcome** (409 `JOB_ALREADY_FINISHED`).
   */
  async cancel(jobId: string): Promise<CancellationResult> {
    return parseCancellationResult(
      await this.#request("POST", `/api/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {
        consume: (res) => this.#parseJson(res),
      }),
    );
  }

  /**
   * Poll until the job reaches a terminal state; return the completed `Job`.
   *
   * Backs off from `pollIntervalMs` to 15s. On a 429 it waits the `Retry-After`
   * seconds. A failed job throws JobFailedError; exceeding `timeoutMs` throws
   * Image2PPTTimeoutError (the job itself may still be running).
   */
  async wait(jobId: string, options: WaitOptions = {}): Promise<Job> {
    const pollInterval = options.pollIntervalMs ?? 5_000;
    const timeout = options.timeoutMs ?? 1_800_000;
    // Monotonic clock so a system-time jump can't skew the deadline (mirrors the
    // Python client's time.monotonic()).
    const started = performance.now();
    const deadline = started + timeout;
    let interval = pollInterval;

    for (;;) {
      let job: Job;
      try {
        job = await this.getJob(jobId);
      } catch (err) {
        if (err instanceof RateLimitedError) {
          const waitMs = err.retryAfter != null ? err.retryAfter * 1000 : interval;
          await this.#sleepUntil(deadline, waitMs, jobId);
          continue;
        }
        // A single poll failed. The job itself is fine — the question is only
        // whether asking again could go better, and the error answers that itself
        // through `isTransient`: a 5xx, a dropped connection, a request that
        // stalled. Back off and ask again until the deadline.
        //
        // Anything else ends the wait, and that now includes an error this client
        // did not expect at all. It used to be the opposite: "not one of ours" was
        // read as "transient", so a bug in this SDK was swallowed and retried for
        // the full half hour before surfacing as a timeout. The mirror-image bug
        // was worse in practice — a single slow status poll is reported as this
        // SDK's own error, so "one of ours" made it fatal and one stalled poll
        // killed the whole wait.
        if (!(err instanceof Image2PPTError) || !err.isTransient) throw err;
        await this.#sleepUntil(deadline, interval, jobId);
        interval = Math.min(interval * 1.5, 15_000);
        continue;
      }

      await options.onProgress?.(job, performance.now() - started);
      if (job.isCompleted) return job;
      if (job.isFailed) {
        const err = job.error ?? undefined;
        const ErrorClass = err?.code === "JOB_CANCELLED" ? JobCancelledError : JobFailedError;
        throw new ErrorClass(err?.message ?? "conversion failed", {
          code: err?.code,
          job,
        });
      }

      await this.#sleepUntil(deadline, interval, jobId);
      interval = Math.min(interval * 1.5, 15_000);
    }
  }

  /**
   * Download a completed job's PPTX to `destPath`; return that path. Throws
   * NotReadyError (409), JobNotFoundError (404), or OutputExpiredError (410).
   *
   * **`destPath` either holds a complete deck or is not written at all.** The bytes
   * go to a temporary file beside it and are renamed into place once the last one
   * arrives, so a connection dropped mid-download cannot leave a truncated `.pptx`
   * that opens in a file listing and nowhere else. That matters most for
   * `convertAll`, whose contract is "the decks already downloaded stay on disk" — a
   * half-written `part-02.pptx` would be indexed as one of them.
   */
  async download(jobId: string, destPath: string): Promise<string> {
    // Same directory as the destination, so the rename is atomic rather than a
    // cross-filesystem copy.
    const partial = join(dirname(destPath), `.${basename(destPath)}.${randomUUID()}.part`);
    return this.#request("GET", `/api/v1/jobs/${encodeURIComponent(jobId)}/download`, {
      consume: async (res, watchdog) => {
        if (!res.ok) {
          await this.#raiseForError(res);
        }
        try {
          if (res.body) {
            // Stream to disk in chunks so a large PPTX never sits fully in memory
            // (mirrors the Python client's iter_content streaming). A deck of any
            // size downloads fine as long as bytes keep arriving — see `timeoutMs`.
            //
            // `writeFile` over an async iterable, not a `pipeline`: it awaits each
            // write, so back-pressure is inherent and the deck never piles up in
            // memory, and — the reason this download stopped using `pipeline` — it
            // keeps the two ends' failures apart. See `readingBody`.
            //
            // `Readable.fromWeb` rather than iterating the web stream directly:
            // async iteration over a `ReadableStream` has not been available for the
            // whole range of Node versions this package supports, and the adapter
            // has. It is a byte-mode wrapper, so it does not buffer a megabyte of
            // deck the way an object-mode one would.
            const source = Readable.fromWeb(
              res.body as Parameters<typeof Readable.fromWeb>[0],
            );
            // Load-bearing, despite doing nothing: a stream's `error` with no listener
            // takes the whole process down, and `pipeline` is no longer here to hold
            // one open. `fromWeb` wires the body's failure to this stream from the
            // moment it is built, but nothing is iterating it yet while `writeFile`
            // is opening the file — so a connection reset inside that window has
            // nowhere to go. It decides nothing: a failure that reaches the iterator
            // is still what the caller hears, wrapped by `readingBody`.
            source.on("error", () => undefined);
            try {
              await writeFile(partial, readingBody(source, jobId, () => watchdog.kick()));
            } finally {
              // A destination that could not even be opened leaves `writeFile` never
              // starting the iterator at all, so nothing closes the body and the
              // connection stays open for the life of the process. (A write that
              // fails midway does close it, by throwing out of the `for await`.)
              // Destroying the source covers both, and is a no-op once it has ended.
              source.destroy();
            }
          } else {
            // No body stream (shouldn't happen for a 200 download): buffer as a
            // fallback, wrapped the same way so a failure here is an SDK error too.
            await writeFile(
              partial,
              Buffer.from(
                await res.arrayBuffer().catch((err: unknown) => {
                  throw downloadCutOff(err, jobId);
                }),
              ),
            );
          }
          await rename(partial, destPath);
        } catch (err) {
          await rm(partial, { force: true }).catch(() => undefined);
          throw err;
        }
        return destPath;
      },
    });
  }

  /**
   * One-shot: submit → wait for completion → download to `destPath`.
   *
   * One job, one PPTX — the files must fit in a single submission (200MB of file
   * content, 100 pages; a PDF too large to send is rendered to images if the optional
   * renderer is installed, see `submit`). For more than that, `convertAll` splits the
   * pile and writes one PPTX per batch.
   */
  async convert(
    paths: string[],
    destPath: string,
    options: ConvertOptions = {},
  ): Promise<Job> {
    // Resolved here, not in submit: a wait or download that fails after the job
    // exists must hand back the key too, or retrying convert() would create and pay
    // for a second job.
    const idempotencyKey = resolveIdempotencyKey(options.idempotencyKey);
    const job = await this.submit(paths, { ...options, idempotencyKey });
    try {
      const completed = await this.wait(job.jobId, options);
      await this.download(completed.jobId, destPath);
      return completed;
    } catch (err) {
      if (typeof err === "object" && err !== null) {
        try {
          (err as { idempotencyKey?: string }).idempotencyKey = idempotencyKey;
        } catch {
          // a frozen error object: keep it as it is rather than replace it
        }
      }
      throw err;
    }
  }

  /**
   * Batch version of `convert`: submit everything, wait, download each deck.
   *
   * Files are split with `submitAll`, every batch is submitted first (so the
   * server works on them in parallel), then each job is waited on and downloaded
   * in order.
   *
   * **This writes one PPTX per batch, not one merged deck.** Output files are
   * named `part-01.pptx`, `part-02.pptx`, ... inside `destDir` — stable for the
   * same input, and never overwriting each other. Existing files with those names
   * are overwritten. `convert` is unchanged: one job, one PPTX.
   *
   * `timeoutMs` is the wait cap **per job**, not for the whole pile. If a job
   * fails or runs past it, earlier batches that already downloaded stay on disk
   * and later ones are not waited on. Every job created so far is on the thrown
   * error as `err.submittedJobs` — those are still running with credits reserved,
   * so wait on them rather than resubmitting.
   *
   * Rate limits during submission are waited out — see `submitAll`.
   *
   * @param destDir Directory for the PPTX files. Created **and proven writable
   *   before anything is submitted**, so an unusable destination costs nothing.
   * @returns The written file paths, in batch order.
   */
  async convertAll(
    paths: string[],
    destDir: string,
    options: ConvertAllOptions = {},
  ): Promise<string[]> {
    // Refused before the destination is even created: a plain-JS caller passing
    // `pages` or `idempotencyKey` gets the answer before anything touches the disk.
    batchFields(options);
    // Before anything is submitted: if the destination is unusable, fail now
    // rather than after N jobs exist with credits reserved and nowhere to put
    // their output. This is the one step that can fail for free.
    await ensureWritableDir(destDir);

    const jobs = await this.submitAll(paths, options);

    const written: string[] = [];
    try {
      for (const [index, job] of jobs.entries()) {
        const completed = await this.wait(job.jobId, options);
        const destPath = join(destDir, `part-${String(index + 1).padStart(2, "0")}.pptx`);
        await this.download(completed.jobId, destPath);
        written.push(destPath);
      }
    } catch (err) {
      // Same contract as submitAll: the jobs are already paid for, so the caller
      // gets their ids back instead of having to guess.
      attachSubmittedJobs(err, jobs);
      throw err;
    }
    return written;
  }

  /**
   * One page of the jobs this account submitted through the API, newest first.
   *
   * Jobs deleted on the website are not listed. Each job has `getJob`'s shape minus
   * `pageResults`; for reconciliation, add up `creditsUsed` and `creditsRefunded`.
   * To walk every page, use `iterJobs`.
   *
   * @throws InvalidParameterError A parameter is invalid; `message` says which.
   */
  async listJobs(options: ListJobsOptions = {}): Promise<JobList> {
    const params = new URLSearchParams();
    for (const [name, value] of [
      ["createdFrom", options.createdFrom],
      ["createdTo", options.createdTo],
      ["limit", options.limit],
      ["cursor", options.cursor],
    ] as const) {
      // null/undefined and "" all mean "not given"; everything else goes as given,
      // so the service is the one to judge it — `limit: 0` included.
      if (value != null && value !== "") params.set(name, String(value));
    }
    const query = params.toString();
    return new JobList(
      await this.#request("GET", `/api/v1/jobs${query ? `?${query}` : ""}`, {
        consume: (res) => this.#parseJson(res),
      }),
    );
  }

  /**
   * Every job `listJobs` would list, following `nextCursor` to the end.
   *
   * `limit` is the page size, not a cap on how many jobs come back. A 429 is waited
   * out (`Retry-After`, else 5s), and a page that fails in a way worth repeating
   * (`isTransient`) is fetched again after a short backoff — at most 10 attempts per
   * page before the error is thrown.
   *
   * ```ts
   * for await (const job of client.iterJobs({ createdFrom: "2026-10-01" })) { ... }
   * ```
   */
  async *iterJobs(options: Omit<ListJobsOptions, "cursor"> = {}): AsyncGenerator<Job> {
    let cursor: string | undefined;
    for (;;) {
      const page = await this.#listPageWithRetries({ ...options, cursor });
      yield* page.data;
      if (page.nextCursor === null) return;
      cursor = page.nextCursor;
    }
  }

  /** Return account info: `{ email, credits }` (available credits). */
  async account(): Promise<Account> {
    return (await this.#request("GET", "/api/v1/account", {
      consume: (res) => this.#parseJson(res),
    })) as unknown as Account;
  }

  // ----- internals --------------------------------------------------- //
  /**
   * Submit one batch, waiting out rate limits while `budget` allows.
   *
   * The batch was prepared (images compressed) once, in `submitAll`, and gets its
   * `Idempotency-Key` once, here, before the loop — so every attempt sends the very
   * same request under the same key, which is what lets the service recognise a
   * resend.
   *
   * A 429 to a first attempt is the server saying it did *not* take the submission —
   * the batch's key is new, so nothing was created and nothing charged — and trying
   * the same batch again is free.
   * Both flavors (per-minute page quota, concurrent-job cap) carry a `Retry-After` and
   * are handled identically; when the header is missing we fall back to a fixed wait.
   * A 429 to a resend is waited out inside `#submitWithKey`; if that gives up, an
   * earlier attempt may have created the job, so the error goes straight to the
   * caller instead of being retried here as if nothing had been taken. The caller
   * cannot rebuild this batch's request to resend it under its key, so the error says
   * to look for the job with `listJobs()` first and carries the batch's files as
   * `batchPaths`. Other failures are retried inside `#submitWithKey`.
   */
  async #submitBatch(
    files: PreparedFile[],
    fields: Record<string, string>,
    budget: WaitBudget,
  ): Promise<Job> {
    const key = resolveIdempotencyKey(undefined);
    // Two things stop this: the shared waiting `budget`, and MAX_BATCH_ATTEMPTS. The
    // budget bounds time spent waiting; the attempt count bounds the uploads, which
    // the budget cannot see — a server answering `Retry-After: 1` forever costs almost
    // no budget per round while re-sending the whole batch every time.
    let attemptsLeft = MAX_BATCH_ATTEMPTS;
    for (;;) {
      try {
        return await this.#submitWithKey(
          () => this.#postFiles(files, fields, key),
          key,
          "; an earlier attempt to send this batch may already have created its job — " +
            "find it with listJobs() before sending these files again (err.batchPaths " +
            "lists them; err.idempotencyKey is the key the batch was sent under)",
        );
      } catch (err) {
        if (!(err instanceof RateLimitedError)) throw err;
        if (AFTER_RESEND.has(err)) {
          err.batchPaths = [...new Set(files.map((file) => file.path))];
          throw err;
        }
        attemptsLeft -= 1;
        // On the last attempt, do not wait first: nothing follows the wait, so it
        // would only delay the error the caller is already getting.
        if (attemptsLeft <= 0 || !(await budget.spend(rateLimitDelayMs(err)))) throw err;
      }
    }
  }

  /**
   * Send one submission until its outcome is known; see `submit` for the rules.
   *
   * `send` makes one attempt and must send the identical request every time, under
   * `key`. Whatever finally escapes carries `key` as `idempotencyKey`, so the caller
   * can resend safely.
   *
   * A 429 to the *first* attempt is left to the caller: nothing was sent before it,
   * so with a new key nothing was taken. A 429 to a *resend* is different. An earlier attempt of
   * this call may have reached the service and created the job, and a 429 does not
   * say whether it did — so it is waited out like `IDEMPOTENCY_KEY_IN_PROGRESS`, on
   * the same attempts and the same budget, and resent under the same key. If that
   * runs out, the error says an earlier attempt may have created the job
   * (`resendNote` is appended to its message) and is marked (`AFTER_RESEND`) so
   * `#submitBatch` does not wait it out as an ordinary 429.
   */
  async #submitWithKey(
    send: () => Promise<Job>,
    key: string,
    resendNote = "; an earlier attempt of this call may already have created the job — " +
      "resend with the same idempotencyKey (err.idempotencyKey), not without it, or " +
      "find the job with listJobs()",
  ): Promise<Job> {
    let retriesUsed = 0;
    let inProgressAttempts = 0;
    const inProgressBudget = new WaitBudget(IN_PROGRESS_MAX_WAIT_MS);
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await send();
        } catch (err) {
          const resent429 = err instanceof RateLimitedError && attempt > 1;
          if (err instanceof IdempotencyKeyInProgressError || resent429) {
            inProgressAttempts += 1;
            const delay = Math.max((err.retryAfter ?? 0) * 1000, IN_PROGRESS_MIN_WAIT_MS);
            if (
              inProgressAttempts >= IN_PROGRESS_MAX_ATTEMPTS ||
              !(await inProgressBudget.spend(delay))
            ) {
              if (resent429) {
                err.message += resendNote;
                AFTER_RESEND.add(err);
              }
              throw err;
            }
            continue;
          }
          if (err instanceof APIConnectionError || err instanceof ServerError) {
            const delay = SUBMIT_RETRY_DELAYS_MS[retriesUsed];
            if (delay === undefined) throw err;
            retriesUsed += 1;
            await sleep(delay);
            continue;
          }
          if (err instanceof IdempotencyKeyMismatchError && attempt > 1) {
            // Only a request that created a job holds its key, so an earlier attempt
            // of this very call did — and the files changed on disk in between, or
            // this would have been a replay.
            err.message +=
              "; an earlier attempt of this call did create a job with this key before " +
              "the request changed (did a file change on disk?) — find it with listJobs()";
          }
          throw err;
        }
      }
    } catch (err) {
      // Not only SDK errors: a PDF that vanished between attempts fails with a
      // filesystem error, and the first attempt may already have created the job.
      if (typeof err === "object" && err !== null) {
        try {
          (err as { idempotencyKey?: string }).idempotencyKey = key;
        } catch {
          // a frozen error object: keep it as it is rather than replace it
        }
      }
      throw err;
    }
  }

  /**
   * One `listJobs` page for `iterJobs`, retried while that is worth it.
   *
   * Listing is a read, so repeating it is free: a 429 waits `Retry-After` and anything
   * `isTransient` backs off, both within `MAX_BATCH_ATTEMPTS`.
   */
  async #listPageWithRetries(options: ListJobsOptions): Promise<JobList> {
    let backoff = 1_000;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.listJobs(options);
      } catch (err) {
        if (attempt >= MAX_BATCH_ATTEMPTS) throw err;
        if (!(err instanceof Image2PPTError) || !err.isTransient) throw err;
        if (err instanceof RateLimitedError) {
          await sleep(rateLimitDelayMs(err));
        } else {
          await sleep(backoff);
          backoff = Math.min(backoff * 2, 15_000);
        }
      }
    }
  }

  /**
   * Prepare paths once, so pre-flight, batching, and multipart share identical bytes.
   *
   * Bounded on purpose. `submitAll` takes an arbitrarily long list, and preparing one
   * image holds the whole source file in memory while it is decoded and re-encoded.
   * Preparing them all at once meant a few hundred photos put a few hundred whole
   * files in memory simultaneously — enough to take the process down before a single
   * byte was uploaded. A small pool keeps the decoder busy and the peak flat.
   */
  async #prepareFiles(paths: string[]): Promise<PreparedFile[]> {
    const prepared = new Array<PreparedFile>(paths.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (let index = next++; index < paths.length; index = next++) {
        prepared[index] = await this.#prepareFile(paths[index]!);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PREPARE_CONCURRENCY, paths.length) }, worker),
    );
    return prepared;
  }

  /**
   * Pre-flight for one submission, rendering oversized PDFs when that is the only
   * way it fits. Resolves to the files to send and the `pages` to send with them.
   *
   * A submission that fits goes out exactly as given. One that does not — a PDF over
   * its per-file cap, or more file content than one request may carry — can only be
   * helped by rendering a PDF into page images, and only if the optional renderer is
   * installed; without it this throws the size error, with a note on the renderer.
   * Anything else over a limit (an image over its cap, too many pages) throws as it
   * always has: rendering cannot fix it.
   */
  async #fitSubmission(
    files: PreparedFile[],
    pages: string | undefined,
  ): Promise<{ files: PreparedFile[]; pages: string | undefined }> {
    for (const file of files) {
      if (file.isImage) checkFileSize(file.path, file.size, false);
    }
    const pdfCount = files.filter((file) => !file.isImage).length;
    checkSubmissionPages(files.length - pdfCount, pdfCount, pages);
    if (fits(files)) return { files, pages };
    const renderer = pdfCount ? await loadRenderer() : undefined;
    if (renderer === undefined) {
      try {
        checkPrepared(files, pages);
      } catch (err) {
        throw pdfCount ? withRendererHint(err) : err;
      }
    }
    try {
      return await this.#renderUntilItFits(renderer!, files, pages);
    } finally {
      renderer!.destroy();
    }
  }

  /**
   * Render PDFs into page images, largest first, until the submission fits.
   *
   * Rules, shared with the Python SDK:
   * - Every PDF's pages are counted first, so the page limit — and `pages`, now that
   *   the total is known — are checked exactly, before anything is rendered.
   * - With `pages`, the selection is resolved here: a file with nothing selected
   *   is left out, and a rendered PDF becomes only its
   *   selected pages. What is sent is re-numbered to match, and when every page sent
   *   is selected, no `pages` is sent at all.
   * - PDFs are rendered largest on disk first (ties: the earlier one), and only
   *   until the submission fits. A PDF that is not rendered goes as it is.
   */
  async #renderUntilItFits(
    renderer: PdfRenderer,
    prepared: PreparedFile[],
    pages: string | undefined,
  ): Promise<{ files: PreparedFile[]; pages: string | undefined }> {
    const selection = normalizePages(pages);
    // One PDF open at a time: the renderer reads a PDF into its memory whole, so
    // holding them all would need the sum of their sizes rather than the largest.
    const counts: number[] = [];
    for (const file of prepared) {
      if (file.isImage) {
        counts.push(1);
        continue;
      }
      const doc = await RenderablePdf.open(renderer, file.path);
      counts.push(doc.pageCount);
      doc.close();
    }
    const total = counts.reduce((sum, count) => sum + count, 0);
    let chosen: number[][];
    if (selection !== undefined) {
      checkPageSelection(selection, total);
      chosen = pagesPerFile(parsePages(selection), counts);
    } else {
      if (total > MAX_PAGES_PER_JOB) {
        throw new TooManySlidesError(
          `these files hold ${total} pages in one submission, over the ` +
            `${MAX_PAGES_PER_JOB}-page-per-job limit; use submitAll() or convertAll() ` +
            "to split them into jobs automatically",
          { code: "TOO_MANY_SLIDES" },
        );
      }
      chosen = counts.map((count) => Array.from({ length: count }, (_, i) => i + 1));
    }

    const slots = prepared.flatMap((file, index): Slot[] =>
      chosen[index]!.length
        ? [{ files: [file], pages: counts[index]!, selected: chosen[index]!, index }]
        : [],
    );
    const pdfSlots = slots
      .filter((slot) => !slot.files[0]!.isImage)
      .sort((a, b) => b.files[0]!.size - a.files[0]!.size || a.index - b.index);
    for (const slot of pdfSlots) {
      if (fits(slots.flatMap((s) => s.files))) break;
      const path = slot.files[0]!.path;
      const doc = await RenderablePdf.open(renderer, path);
      const rendered: PreparedFile[] = [];
      try {
        for (const page of slot.selected) {
          rendered.push(await this.#prepareRenderedPage(doc, path, page));
        }
      } finally {
        doc.close();
      }
      slot.files = rendered;
      slot.pages = rendered.length;
      slot.selected = rendered.map((_, i) => i + 1);
    }

    const files = slots.flatMap((slot) => slot.files);
    let newSelection: string | undefined;
    if (selection !== undefined) {
      const numbers: number[] = [];
      let offset = 0;
      for (const slot of slots) {
        for (const page of slot.selected) numbers.push(offset + page);
        offset += slot.pages;
      }
      if (numbers.length < offset) newSelection = formatPages(numbers);
    }
    // The usual gate, on what will actually be sent. If rendering everything that
    // could be rendered still does not fit, this is where that is thrown.
    checkPrepared(files, newSelection);
    return { files, pages: newSelection };
  }

  /**
   * What `submitAll` plans with: each file as prepared — and, for a PDF over its
   * per-file cap, each of its pages rendered, if the optional renderer is installed.
   * Those pages are ordinary images to the planner.
   *
   * A rendered page is kept only as its size and page number, not its bytes: a PDF
   * large enough to land here can have hundreds of pages, and holding every one of
   * them would make memory grow with the page count. `#renderBatch` renders a
   * batch's pages again just before that batch is sent — the same page renders to
   * the same bytes, so the plan still holds. The Python SDK does the same.
   */
  async #expandOversizedPdfs(files: PreparedFile[]): Promise<PreparedFile[]> {
    if (!files.some((file) => !file.isImage && file.size > maxFileBytes(true))) return files;
    const renderer = await loadRenderer();
    const expanded: PreparedFile[] = [];
    try {
      for (const file of files) {
        if (file.isImage || file.size <= maxFileBytes(true)) {
          expanded.push(file);
          continue;
        }
        if (renderer === undefined) {
          try {
            checkFileSize(file.path, file.size, true);
          } catch (err) {
            throw withRendererHint(err);
          }
        }
        const doc = await RenderablePdf.open(renderer!, file.path);
        try {
          for (let page = 1; page <= doc.pageCount; page++) {
            const planned = await this.#prepareRenderedPage(doc, file.path, page);
            delete planned.buffer;
            expanded.push(planned);
          }
        } finally {
          doc.close();
        }
      }
    } finally {
      renderer?.destroy();
    }
    return expanded;
  }

  /**
   * One planned batch, ready to send: the PDF pages `#expandOversizedPdfs` planned are
   * rendered again, one PDF open at a time. Called once per batch, before its retry
   * loop, so every attempt sends the same bytes.
   */
  async #renderBatch(files: PreparedFile[]): Promise<PreparedFile[]> {
    if (files.every((file) => file.pdfPage === undefined || file.buffer !== undefined)) {
      return files;
    }
    const renderer = await loadRenderer();
    if (renderer === undefined) {
      // Planning rendered these pages, so the renderer was there a moment ago.
      throw new Image2PPTError("the optional PDF renderer is no longer available");
    }
    let doc: RenderablePdf | undefined;
    let docPath: string | undefined;
    try {
      const ready: PreparedFile[] = [];
      for (const file of files) {
        if (file.pdfPage === undefined || file.buffer !== undefined) {
          ready.push(file);
          continue;
        }
        if (doc === undefined || docPath !== file.path) {
          doc?.close();
          doc = undefined;
          doc = await RenderablePdf.open(renderer, file.path);
          docPath = file.path;
        }
        ready.push(await this.#prepareRenderedPage(doc, file.path, file.pdfPage));
      }
      return ready;
    } finally {
      doc?.close();
      renderer.destroy();
    }
  }

  /** One page of a PDF, rendered and then prepared exactly like an uploaded image. */
  async #prepareRenderedPage(
    doc: RenderablePdf,
    path: string,
    page: number,
  ): Promise<PreparedFile> {
    const { buffer, mime } = await compressImageForUpload(await doc.renderPng(page), "image/png");
    const name = basename(path);
    const stem = name.slice(0, Math.max(0, name.length - extname(name).length));
    return {
      path,
      name: `${stem}-page-${page}${mime === "image/jpeg" ? ".jpg" : ".png"}`,
      mime,
      buffer,
      size: buffer.byteLength,
      isImage: true,
      pdfPage: page,
    };
  }

  /** Resolve one path to its exact multipart metadata and wire size. */
  async #prepareFile(path: string): Promise<PreparedFile> {
    const name = basename(path);
    const mime = guessMime(name);
    if (!isImageMime(mime)) {
      // PDF files are only stat-ed here; their bytes are streamed while building the
      // multipart body so a large document never occupies client memory.
      const size = (await stat(path)).size;
      if (size > MAX_IMAGE_FILE_BYTES) await checkPdfHeader(path, size);
      return { path, name, mime, size, isImage: false };
    }

    // Read outside the try: a missing or unreadable path is a filesystem problem, not
    // an invalid image, and the PDF branch above lets its own ENOENT/EACCES through.
    const raw = await readFile(path);
    let compressed: CompressedImage;
    try {
      compressed = await compressImageForUpload(raw, mime);
    } catch (err) {
      // An SDK error here is preparation refusing to run at all (no native decoder
      // for this platform), not a verdict on this file. Passing it through keeps it
      // from being reported as a bad image.
      if (err instanceof Image2PPTError) throw err;
      // Corrupt, truncated, or undecodable image. Surfaced as an SDK error, matching
      // the Python client, so callers catching Image2PPTError never see a raw decoder
      // type leak out of this SDK.
      throw new InvalidFileError(
        `could not read image "${name}": ${err instanceof Error ? err.message : String(err)}`,
        { code: "INVALID_FILE" },
      );
    }
    const buffer = compressed.buffer;
    const outputName =
      compressed.mime === "image/jpeg" && !/\.jpe?g$/i.test(name)
        ? `${name.slice(0, Math.max(0, name.length - extname(name).length))}.jpg`
        : name;
    return {
      path,
      name: outputName,
      mime: compressed.mime,
      buffer,
      size: buffer.byteLength,
      isImage: true,
    };
  }

  /**
   * POST the multipart submission once, under `key`.
   *
   * PDFs are reopened and streamed from disk on every attempt; images go from the
   * bytes compressed once in `#prepareFile`, so a resend carries the same image bytes
   * as the first attempt.
   */
  async #postFiles(
    files: PreparedFile[],
    fields: Record<string, string>,
    key: string,
  ): Promise<Job> {
    return this.#request("POST", "/api/v1/jobs", {
      // Rebuilt per attempt: a retry needs a body that has not been consumed.
      body: (watchdog) =>
        buildMultipart(
          files,
          fields,
          () => watchdog.kick(),
          () => watchdog.bodySent(),
        ),
      headers: { "Idempotency-Key": key },
      answerTimeoutMs: SUBMIT_ANSWER_MIN_TIMEOUT_MS,
      consume: (res) => this.#parseSubmission(res),
    });
  }

  /** A submission's answer: the job, marked when the service replayed it. */
  async #parseSubmission(res: Response): Promise<Job> {
    const job = Job.fromJson(await this.#parseJson(res));
    job.replayed = headerIsTrue(res.headers.get("Idempotent-Replayed"));
    return job;
  }

  /**
   * Make one HTTP request and consume its response, under an idle watchdog.
   *
   * The response body is read inside `consume` rather than after this returns,
   * because the watchdog has to cover it: a body that starts arriving and then
   * stops is exactly the failure `timeoutMs` is there to catch, and it happens
   * after the headers are in. `consume` is handed the watchdog so a path that
   * streams — only `download` — can report each chunk as progress; the short JSON
   * bodies do not need to, since a JSON reply that takes longer than the whole
   * idle budget to arrive genuinely is stuck.
   *
   * Every failure *of the request* leaves here as an `Image2PPTError`. The READMEs
   * promise that, and four different platform errors used to escape it: a transport
   * failure as undici's opaque `TypeError: fetch failed`, an unparseable 2xx body as
   * a raw `SyntaxError`, a job body missing its own id as no error at all, and a
   * download cut off mid-stream as whatever the stream happened to throw.
   *
   * The caller's own disk is the one deliberate exception, and it is deliberate:
   * `download` writes inside its `consume`, and an `ENOSPC` / `EACCES` / `ENOENT`
   * from that write passes through here untouched, because the operating system
   * already named the thing the caller has to go and fix. Do not be tempted to wrap
   * it — a disk that is full is not a transport failure and must not carry
   * `isTransient`. See `readingBody`.
   */
  async #request<T>(
    method: string,
    path: string,
    options: {
      /**
       * Builds the request body. A callback rather than a value because the body
       * streams and needs the watchdog, which does not exist until the request does.
       */
      body?: (watchdog: IdleWatchdog) => {
        body: RequestBody;
        contentType: string;
        contentLength: number;
      };
      consume: (res: Response, watchdog: IdleWatchdog) => Promise<T>;
      /** Extra request headers, e.g. `Idempotency-Key`. */
      headers?: Record<string, string>;
      /**
       * Floor for the wait between the body being sent and the answer arriving, for
       * a request the service may legitimately take a while to answer. Raised to the
       * client's `timeoutMs` if that is longer.
       */
      answerTimeoutMs?: number;
    },
  ): Promise<T> {
    const timeoutMs = this.timeoutMs;
    const watchdog = new IdleWatchdog(
      timeoutMs,
      (ms, waitingForAnswer) =>
        waitingForAnswer
          ? `request to ${path} was sent but got no answer within ${ms}ms`
          : `request to ${path} went ${ms}ms with no data moving ` +
            "(timeoutMs is an idle timeout, not a limit on how long a transfer may take)",
      options.answerTimeoutMs,
    );
    try {
      const payload = options.body?.(watchdog);
      // A body given whole (not a stream) goes out with the request, so the wait
      // for the answer starts right away. A streamed body says so itself at its end.
      if (payload !== undefined && payload.body instanceof Uint8Array) watchdog.bodySent();
      let res: Response;
      try {
        res = await this.#fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.#apiKey}`,
            "User-Agent": USER_AGENT,
            ...(this.acceptLanguage ? { "Accept-Language": this.acceptLanguage } : {}),
            ...options.headers,
            ...(payload
              ? {
                  "Content-Type": payload.contentType,
                  "Content-Length": String(payload.contentLength),
                }
              : {}),
          },
          body: payload?.body,
          signal: watchdog.signal,
          // Node's fetch requires this for a streaming request body. It is ignored by
          // browsers, but this SDK is intentionally server-side only.
          duplex: "half",
        });
      } catch (err) {
        throw this.#asRequestError(err, path);
      }
      // The answer arriving is data moving, so the body starts on a full budget
      // rather than on whatever is left of the one the request was sent under.
      // Without this the wait for the answer is charged twice — once to the
      // request, then again to the body — and a deck the service took a while to
      // start sending is cut off while it is arriving perfectly normally.
      watchdog.answered();
      this.#warnIfDeprecated(res);
      return await options.consume(res, watchdog);
    } finally {
      watchdog.stop();
    }
  }

  /**
   * Turn whatever `fetch` rejected with into this SDK's own error.
   *
   * Order matters here and is not interchangeable. An error the request *body*
   * raised — this client's own code objecting that a file changed underneath the
   * upload, or the watchdog giving up on a stalled one — has to be recognised
   * before the generic transport wrapping, or the caller is told "the connection
   * failed" about a problem that was never on the connection.
   */
  #asRequestError(err: unknown, path: string): Error {
    // The watchdog aborts with its own APITimeoutError, and `fetch` rejects with
    // whatever the signal carried, so this arrives already in the right shape.
    if (err instanceof Image2PPTError) return err;
    // A throw from the request body reaches the caller as undici's bare
    // `TypeError: fetch failed`, with the real reason demoted to `cause`. The body
    // is this client's own code, so when it is the one that objected — a file that
    // changed underneath the upload — its message is the one worth surfacing.
    if (err instanceof Error && err.cause instanceof Image2PPTError) return err.cause;
    // An abort that is not the watchdog's: a caller-supplied `fetch` implementation
    // with its own deadline, or a runtime that aborts with a bare DOMException.
    if (
      err instanceof DOMException &&
      (err.name === "TimeoutError" || err.name === "AbortError")
    ) {
      return new APITimeoutError(`request to ${path} was aborted: ${err.message}`, {
        cause: err,
      });
    }
    // Everything else is the connection itself: refused, reset, DNS, TLS. undici
    // reports all of them as the same unhelpful `TypeError: fetch failed` and hides
    // the actual reason in `cause`, so lift that reason into the message and keep
    // the original reachable.
    return new APIConnectionError(`request to ${path} failed: ${describeCause(err)}`, {
      cause: err,
    });
  }

  /**
   * Log at most one warning if this SDK version has been marked deprecated.
   *
   * A response from a version below the support floor carries a `Deprecation`
   * header — successful ones included, which is why this is checked before the
   * status code rather than after. Presence is the whole signal, the value is not
   * parsed. `Sunset` and `Link` join the message when present. `wait()` polls every
   * few seconds, so this is latched per client.
   *
   * Everything below is inside the guard on purpose: this notice is advisory, and
   * nothing it does — reading the headers included — may turn a served response into
   * a thrown error.
   */
  #warnIfDeprecated(res: Response): void {
    if (!this.warnOnDeprecated || this.#deprecationWarned) return;
    try {
      if (!res.headers.has("Deprecation")) return;
      this.#deprecationWarned = true;
      const parts = [
        `This image2ppt Node SDK (${VERSION}) has been marked deprecated.`,
      ];
      const url = linkUrl(res.headers.get("Link"));
      if (url) parts.push(`See ${url} for what changed.`);
      const sunset = res.headers.get("Sunset");
      if (sunset) parts.push(`Support is planned to end ${sunset}.`);
      parts.push(
        "Pass warnOnDeprecated: false to Image2PPTClient() to silence this warning.",
      );
      console.warn(parts.join(" "));
    } catch {
      // Advisory only: neither a throwing console.warn nor an unexpected response
      // object may fail the request.
    }
  }

  /**
   * The JSON body of a successful response.
   *
   * A 2xx that is not JSON is a real thing to meet — a captive portal, a CDN error
   * page, a proxy that replaced the response — and it used to escape as a raw
   * `SyntaxError` from `res.json()`, which is not an `Image2PPTError` and so was
   * not catchable the way the README says every failure is.
   */
  async #parseJson(res: Response): Promise<Record<string, unknown>> {
    if (!res.ok) {
      await this.#raiseForError(res);
    }
    try {
      return (await res.json()) as Record<string, unknown>;
    } catch (err) {
      // The watchdog's abort comes through here too when the body stalls partway.
      if (err instanceof Image2PPTError) throw err;
      if (err instanceof SyntaxError) {
        throw new MalformedResponseError(
          `${res.status} response was not JSON: ${err.message}`,
          { statusCode: res.status, cause: err },
        );
      }
      // The body started and then stopped arriving: a transport failure, not a
      // parsing one, and worth retrying where a mangled body would not be.
      throw new APIConnectionError(
        `${res.status} response body did not finish arriving: ${describeCause(err)}`,
        { statusCode: res.status, cause: err },
      );
    }
  }

  /**
   * Raise the mapped error for a non-2xx, reading the `{ error: ... }` envelope.
   *
   * Reading that envelope is itself a read off the socket, and `download` reaches
   * here with a response whose body has not arrived yet — so the connection can
   * still die at this point. A body that failed to **parse** is nothing worth
   * reporting: the status code already says what happened, and an HTML gateway page
   * adds nothing. A body that never finished **arriving** is a transport failure and
   * has to be raised as one, exactly as the Python client does.
   */
  async #raiseForError(res: Response): Promise<never> {
    let code: string | undefined;
    let message: string | undefined;
    let index: number | undefined;
    try {
      const body = (await res.json()) as {
        error?: { code?: string; message?: string; index?: unknown };
      };
      if (body && typeof body === "object" && body.error) {
        code = body.error.code;
        message = body.error.message;
        // A whole, non-negative number only: `3.0` is 3, `"1"`, `true`, `-1` and
        // `1.5` are no index at all — the same reading as the Python client.
        const raw = body.error.index;
        const whole = wholeNumber(raw);
        if (whole !== null && whole >= 0) index = whole;
      }
    } catch (err) {
      // The watchdog's abort comes through here when the error body stalls partway.
      if (err instanceof Image2PPTError) throw err;
      if (!(err instanceof SyntaxError)) {
        throw new APIConnectionError(
          `${res.status} error body did not finish arriving: ${describeCause(err)}`,
          { statusCode: res.status, cause: err },
        );
      }
      // non-JSON error body (e.g. a gateway HTML page): fall back to status text
    }
    throw exceptionFor({
      statusCode: res.status,
      code,
      message: message ?? `request failed (HTTP ${res.status})`,
      retryAfter: parseRetryAfter(res.headers.get("Retry-After")),
      index,
    });
  }

  /**
   * Sleep `ms`, but never past `deadline` and never past `MAX_SLEEP_MS`.
   *
   * The `MAX_SLEEP_MS` clamp is not redundant with the deadline: `deadline` comes from
   * the caller's `timeoutMs`, so both bounds here can be caller-supplied and neither
   * constrains the other. See `MAX_SLEEP_MS` for what an out-of-range wait does.
   */
  async #sleepUntil(deadline: number, ms: number, jobId: string): Promise<void> {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new Image2PPTTimeoutError(`timed out waiting for job ${jobId}`, jobId);
    }
    await sleep(Math.min(ms, remaining, MAX_SLEEP_MS));
  }
}

/**
 * Pre-flight, before a single byte goes out: an oversized request is not answered
 * with an error, it is cut off — so it must never be sent.
 */
function checkPrepared(files: PreparedFile[], pages: string | undefined): void {
  // After image preparation, because these are the exact bytes that will be
  // transmitted, not the potentially much larger source files.
  for (const file of files) checkFileSize(file.path, file.size, !file.isImage);
  checkSubmission(
    files.reduce((total, file) => total + file.size, 0),
    files.filter((file) => file.isImage).length,
    // A PDF's real page count is only known server-side; counting it as at least 1
    // is what stops "100 images + a PDF" from being sent as a submission that is
    // certain to come back over the page limit.
    files.filter((file) => !file.isImage).length,
    pages,
  );
}

/**
 * The fields for `submitAll` / `convertAll`, refusing the two options that cannot
 * span several batches. The types already leave them out; this is for plain
 * JavaScript, where a silently ignored `pages` would convert pages nobody asked for.
 */
function batchFields(options: SubmitAllOptions): Record<string, string> {
  const extra = options as SubmitOptions;
  for (const name of ["pages", "idempotencyKey"] as const) {
    if (extra[name] !== undefined) {
      throw new TypeError(
        `${name} is not supported by submitAll / convertAll: it cannot span several ` +
          "batches. Use submit() for one submission",
      );
    }
  }
  return submissionFields(options);
}

/** Pull the URL out of a `Link: <url>; rel=...` header, or null. */
function linkUrl(value: string | null): string | null {
  if (!value) return null;
  const start = value.indexOf("<");
  const end = value.indexOf(">", start + 1);
  if (start === -1 || end === -1) return null;
  const url = value.slice(start + 1, end).trim();
  return url || null;
}

/**
 * `Retry-After` as plain decimal seconds — the only spelling this client accepts.
 *
 * Written with `[0-9]` and an explicit leading/trailing space-or-tab rather than `\d`
 * and `trim()`. Python's `\d` matches every Unicode decimal digit and JavaScript's
 * matches only ASCII, so `Retry-After: ５` would be five seconds to one client and
 * unparseable to the other — the exact two-client disagreement this pattern exists to
 * remove. Space and tab are the only whitespace HTTP allows around a field value;
 * `trim()` would also eat Unicode spaces that never belong there.
 */
const RETRY_AFTER_SECONDS = /^[ \t]*([0-9]+(?:\.[0-9]+)?)[ \t]*$/;

/**
 * Longest delay this client will ever wait in one go, in milliseconds (~24.8 days).
 *
 * The line is this platform's timer range: a delay past 2**31-1 milliseconds is not
 * representable, and `setTimeout` silently clamps it to *1 millisecond* — so an
 * out-of-range wait turns into "retry immediately, at full speed". Python fails
 * differently on the same input (`time.sleep` raises `OverflowError`), which is the
 * other half of the problem: the two clients would stop agreeing. Drawing the line at
 * the same number in both keeps them in step. Nothing legitimate lives out here.
 *
 * It bounds **every** wait, not just a server-sent `Retry-After`: the polling backoff
 * is seeded from the caller's own `pollIntervalMs`, and on repeated 429s without a
 * `Retry-After` that seed is reused unchanged — so an absurd `pollIntervalMs` with a
 * large enough `timeoutMs` would reach the timer the same way.
 */
const MAX_SLEEP_MS = 2 ** 31 - 1;

/**
 * How many times one batch may be re-sent after a 429 before giving up.
 *
 * The waiting budget alone does not bound the work: a server answering
 * `Retry-After: 1` indefinitely costs only a second per round, so a 30-minute budget
 * would buy ~1800 rounds — and every round re-uploads the whole batch, tens of
 * megabytes at a time. A server still refusing after this many tries is not going to
 * be talked round by more of them.
 */
const MAX_BATCH_ATTEMPTS = 10;

/**
 * Parse the `Retry-After` header as seconds (contract: integer seconds).
 *
 * Anything unusable comes back as `undefined` so the caller falls back to its own
 * wait: a missing header, an HTTP-date, a negative value, a value past `MAX_SLEEP_MS`
 * once converted, or any spelling that is not plain decimal seconds.
 *
 * The syntax is matched explicitly rather than handed to `Number`. Both languages'
 * parsers are lenient in their own way — `Number` takes `"0x10"` as 16, Python's
 * `float` takes `"1e3"` and `"nan"` — so "whatever the parser accepts" would mean the
 * two clients disagreeing about the same header. One pattern, one answer.
 *
 * A usable value is floored at `MIN_RETRY_AFTER_SECONDS` — see that constant for why
 * zero cannot be taken literally.
 */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const match = RETRY_AFTER_SECONDS.exec(value);
  if (match === null) return undefined;
  const seconds = Number(match[1]);
  if (seconds * 1000 > MAX_SLEEP_MS) return undefined;
  return Math.max(seconds, MIN_RETRY_AFTER_SECONDS);
}
