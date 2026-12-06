/**
 * Optional client-side PDF rendering, for a PDF too large to upload as it is.
 *
 * Only used when a submission would not fit — a PDF over its per-file cap, or files
 * adding up to more than one request may carry — **and** the optional renderer is
 * installed (`npm install @hyzyla/pdfium@2`, PDFium compiled to WebAssembly: no native
 * binary). The PDF is then turned into one image per page, and those go through the
 * same preparation as any image the caller uploads. Without the renderer nothing
 * here runs, and the client refuses the submission locally, exactly as before.
 *
 * A page is rendered so its long edge is `RENDER_LONG_EDGE` pixels, then uploaded as
 * an image. The Python SDK renders to the same pixel size by the same formula:
 * changing anything here means changing it there too.
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import { rgbaToPng } from "./compress.js";
import { Image2PPTError, InvalidFileError } from "./errors.js";

/** Long edge, in pixels, of a rendered PDF page. */
export const RENDER_LONG_EDGE = 2000;

/** Appended to a size error when rendering could have fixed it but is not installed. */
export const RENDERER_HINT =
  "Installing the optional PDF renderer (npm install @hyzyla/pdfium@2) lets the " +
  "client turn a PDF that is too large into page images before uploading";

// The renderer's own types stay out of this package's public declarations: it is an
// optional peer, and a user without it must still be able to compile against us.
interface PdfiumPage {
  getOriginalSize(): { originalWidth: number; originalHeight: number };
  render(options: {
    width: number;
    height: number;
    scale: number;
    render: "bitmap";
    renderFormFields: boolean;
  }): Promise<{ width: number; height: number; data: Uint8Array }>;
}

interface PdfiumDocument {
  getPageCount(): number;
  getPage(index: number): PdfiumPage;
  destroy(): void;
}

/** An initialised renderer. Each one owns its own memory; `destroy()` frees it. */
export interface PdfRenderer {
  loadDocument(data: Uint8Array): Promise<PdfiumDocument>;
  destroy(): void;
}

interface PdfiumModule {
  PDFiumLibrary: { init(): Promise<PdfRenderer> };
}

/**
 * A fresh renderer, or `undefined` when the optional package is not installed.
 *
 * Not cached: a WebAssembly memory only ever grows, so a renderer kept for the life
 * of the process would hold on to the largest PDF it ever read. The caller destroys
 * it when done.
 *
 * Installed but unable to start (an incompatible version, a damaged install) is an
 * SDK error that says so — not "not installed", which would point the caller at the
 * wrong fix, and not the raw platform error.
 */
export async function loadRenderer(): Promise<PdfRenderer | undefined> {
  let mod: PdfiumModule;
  try {
    mod = (await import("@hyzyla/pdfium")) as unknown as PdfiumModule;
  } catch {
    return undefined;
  }
  try {
    return await mod.PDFiumLibrary.init();
  } catch (err) {
    throw new Image2PPTError(
      "the optional PDF renderer (@hyzyla/pdfium) is installed but could not be " +
        `started: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/**
 * Pixel size of a page `width` x `height` points: long edge `RENDER_LONG_EDGE`.
 *
 * The short edge rounds half up — the same expression as the Python SDK, whose own
 * `round` rounds half to even, so both get the same size for every page.
 */
export function renderSize(width: number, height: number): [number, number] {
  const scale = RENDER_LONG_EDGE / Math.max(width, height);
  return [
    Math.max(1, Math.floor(width * scale + 0.5)),
    Math.max(1, Math.floor(height * scale + 0.5)),
  ];
}

/** One open PDF: its page count, and each page as a PNG at the render size. */
export class RenderablePdf {
  readonly #doc: PdfiumDocument;
  readonly #name: string;

  private constructor(doc: PdfiumDocument, name: string) {
    this.#doc = doc;
    this.#name = name;
  }

  static async open(renderer: PdfRenderer, path: string): Promise<RenderablePdf> {
    const name = basename(path);
    const data = await readFile(path);
    try {
      return new RenderablePdf(await renderer.loadDocument(data), name);
    } catch (err) {
      throw new InvalidFileError(
        `could not read PDF "${name}" to render it: ${err instanceof Error ? err.message : String(err)}`,
        { code: "INVALID_PDF" },
      );
    }
  }

  get pageCount(): number {
    return this.#doc.getPageCount();
  }

  /** Page `pageNumber` (counted from 1) as a lossless RGB PNG. */
  async renderPng(pageNumber: number): Promise<Buffer> {
    let rendered: { width: number; height: number; data: Uint8Array };
    try {
      const page = this.#doc.getPage(pageNumber - 1);
      const { originalWidth, originalHeight } = page.getOriginalSize();
      const [width, height] = renderSize(originalWidth, originalHeight);
      // Rendered into a bitmap of exactly that size (scale 1), not through a scale
      // factor: a scale rounds the edges its own way, and the two SDKs would disagree
      // by a pixel. Form fields are drawn too, as a viewer shows them.
      rendered = await page.render({
        width,
        height,
        scale: 1,
        render: "bitmap",
        renderFormFields: true,
      });
    } catch (err) {
      throw new InvalidFileError(
        `could not render page ${pageNumber} of PDF "${this.#name}": ` +
          `${err instanceof Error ? err.message : String(err)}`,
        { code: "INVALID_PDF" },
      );
    }
    return rgbaToPng(rendered.data, rendered.width, rendered.height);
  }

  close(): void {
    this.#doc.destroy();
  }
}
