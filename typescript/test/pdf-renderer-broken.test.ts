/**
 * The optional renderer is installed but cannot start: an SDK error that says so,
 * not "not installed" and not the raw platform error. Its own file, because the
 * module mock covers the whole file. Mirrors the Python test of the same name.
 */

import { describe, expect, it, vi } from "vitest";

import { Image2PPTError } from "../src/index.js";
import { loadRenderer } from "../src/pdf-render.js";

vi.mock("@hyzyla/pdfium", () => ({
  PDFiumLibrary: {
    init: async () => {
      throw new Error("WebAssembly.instantiate(): broken module");
    },
  },
}));

describe("a renderer that cannot start", () => {
  it("is an SDK error naming the renderer", async () => {
    const err = await loadRenderer().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Image2PPTError);
    expect((err as Error).message).toContain("@hyzyla/pdfium");
    expect((err as Error).message).toContain("could not be started");
  });
});
