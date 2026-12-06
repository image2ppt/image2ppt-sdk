"""Optional client-side PDF rendering, for a PDF too large to upload as it is.

Only used when a submission would not fit — a PDF over its per-file cap, or files
adding up to more than one request may carry — **and** the optional renderer is
installed (``pip install "image2ppt[pdf]"``, which brings in ``pypdfium2``). The PDF
is then turned into one image per page, and those go through the same preparation
as any image the caller uploads. Without the renderer nothing here runs, and the
client refuses the submission locally, exactly as before.

A page is rendered so its long edge is ``RENDER_LONG_EDGE`` pixels, then uploaded as
an image. The Node SDK renders to the same pixel size by the same formula: changing
anything here means changing it there too.
"""

from __future__ import annotations

import io
import math
import os
from typing import Any, Optional, Tuple

from .errors import Image2PPTError, InvalidFileError

#: Long edge, in pixels, of a rendered PDF page.
RENDER_LONG_EDGE = 2000

#: Appended to a size error when rendering could have fixed it but is not installed.
RENDERER_HINT = (
    'Installing the optional PDF renderer (pip install "image2ppt[pdf]") lets the '
    "client turn a PDF that is too large into page images before uploading"
)


def load_renderer() -> Optional[Any]:
    """The ``pypdfium2`` module, or None when the optional renderer is not installed.

    Imported on every call rather than once: the import system caches it anyway, and
    it keeps the answer honest if the package appears or disappears at runtime.

    Installed but unable to load (a damaged install, a missing native library) is an
    SDK error that says so — not "not installed", which would point the caller at the
    wrong fix, and not the raw platform error.
    """
    try:
        import pypdfium2
    except ImportError:
        return None
    except Exception as exc:
        raise Image2PPTError(
            f"the optional PDF renderer (pypdfium2) is installed but could not be loaded: {exc}"
        ) from exc
    return pypdfium2


def render_size(width: float, height: float) -> Tuple[int, int]:
    """Pixel size of a page ``width`` x ``height`` points: long edge ``RENDER_LONG_EDGE``.

    The short edge rounds half up. Spelled out rather than left to ``round`` (which
    rounds half to even) so the Node SDK, using the same expression, gets the same
    size for every page.
    """
    scale = RENDER_LONG_EDGE / max(width, height)
    return (
        max(1, math.floor(width * scale + 0.5)),
        max(1, math.floor(height * scale + 0.5)),
    )


class RenderablePdf:
    """One open PDF: its page count, and each page as a PNG at the render size."""

    def __init__(self, pdfium: Any, path: str) -> None:
        self._pdfium = pdfium
        self._name = os.path.basename(path)
        try:
            self._doc = pdfium.PdfDocument(path)
            # Form fields are drawn too, as a viewer shows them.
            self._doc.init_forms()
        except pdfium.PdfiumError as exc:
            raise InvalidFileError(
                f"could not read PDF {self._name!r} to render it: {exc}",
                code="INVALID_PDF",
            ) from exc

    @property
    def page_count(self) -> int:
        return len(self._doc)

    def render_png(self, page_number: int) -> bytes:
        """Page ``page_number`` (counted from 1) as a lossless RGB PNG."""
        raw = self._pdfium.raw
        try:
            page = self._doc[page_number - 1]
        except self._pdfium.PdfiumError as exc:
            raise InvalidFileError(
                f"could not read page {page_number} of PDF {self._name!r}: {exc}",
                code="INVALID_PDF",
            ) from exc
        try:
            width, height = render_size(*page.get_size())
            # Rendered into a bitmap of exactly that size, not through a scale factor:
            # a scale rounds the edges its own way, and the two SDKs would disagree by
            # a pixel.
            bitmap = self._pdfium.PdfBitmap.new_native(
                width, height, raw.FPDFBitmap_BGRA, rev_byteorder=True
            )
            bitmap.fill_rect((255, 255, 255, 255), 0, 0, width, height)
            flags = raw.FPDF_ANNOT | raw.FPDF_REVERSE_BYTE_ORDER
            raw.FPDF_RenderPageBitmap(bitmap, page, 0, 0, width, height, 0, flags)
            if page.formenv:
                raw.FPDF_FFLDraw(
                    page.formenv, bitmap, page, 0, 0, width, height, 0, flags & ~raw.FPDF_ANNOT
                )
            image = bitmap.to_pil().convert("RGB")
        finally:
            page.close()
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        return buffer.getvalue()

    def close(self) -> None:
        self._doc.close()

    def __enter__(self) -> "RenderablePdf":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()
