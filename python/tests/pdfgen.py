"""Write small, valid PDFs for the tests — no binaries are committed.

``write_pdf`` builds a PDF of plain vector pages. ``pad_to`` grows the file to an
exact size with an unused stream object whose body is a hole in a sparse file: the
PDF stays valid and renderable, takes almost no disk space, and its size on disk is
whatever the test needs — including past the real 200MB caps.

The TypeScript tests have the same generator (``typescript/test/pdfgen.ts``).
"""

from __future__ import annotations

from typing import List, Optional, Sequence, Tuple

Page = Tuple[float, float, int]  # width pt, height pt, /Rotate


def _objects(pages: Sequence[Page]) -> List[bytes]:
    font_id = 3 + 2 * len(pages)
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [%s] /Count %d >>"
        % (b" ".join(b"%d 0 R" % (4 + 2 * i) for i in range(len(pages))), len(pages)),
    ]
    for index, (width, height, rotate) in enumerate(pages):
        # A filled rectangle plus the page number as text, so pages differ.
        content = (
            f"0 0 1 rg 40 40 {width / 3:.0f} {height / 4:.0f} re f "
            f"BT /F1 36 Tf 60 {height / 2:.0f} Td (Page {index + 1}) Tj ET"
        ).encode()
        objects.append(b"<< /Length %d >>\nstream\n%s\nendstream" % (len(content), content))
        rotate_entry = f" /Rotate {rotate}" if rotate else ""
        objects.append(
            (
                f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}]{rotate_entry} "
                f"/Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {3 + 2 * index} 0 R >>"
            ).encode()
        )
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    return objects


def write_pdf(
    path,
    pages: Sequence[Page] = ((612, 792, 0),),
    pad_to: Optional[int] = None,
) -> str:
    objects = _objects(pages)
    prefix = b"%PDF-1.4\n"
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(prefix))
        prefix += b"%d 0 obj\n%s\nendobj\n" % (number, body)

    hole = 0
    if pad_to is not None:
        offsets.append(len(prefix))
        # Fixed-width length, so the header does not change size with the hole.
        pad_header = b"%d 0 obj\n<< /Length %%012d >>\nstream\n" % (len(objects) + 1)
        prefix += pad_header % 0

    def suffix(hole: int) -> bytes:
        tail = b"\nendstream\nendobj\n" if pad_to is not None else b""
        xref = len(prefix) + hole + len(tail)
        return tail + (
            b"xref\n0 %d\n0000000000 65535 f \n" % (len(offsets) + 1)
            + b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
            + b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n"
            % (len(offsets) + 1, xref)
        )

    if pad_to is not None:
        # The xref offset's digit count depends on the hole; two passes settle it,
        # and the last byte or two is made up with whitespace after %%EOF.
        for _ in range(3):
            hole = pad_to - len(prefix) - len(suffix(hole))
        if hole < 0:
            raise ValueError("pad_to is smaller than the PDF itself")
        prefix = prefix[: -len(pad_header % 0)] + pad_header % hole

    tail = suffix(hole)
    with open(path, "wb") as fh:
        fh.write(prefix)
        if hole:
            fh.seek(hole, 1)  # zeros that take no disk space
        fh.write(tail)
        if pad_to is not None:
            short = pad_to - fh.tell()
            if short < 0:
                raise ValueError(f"padding overshot by {-short} bytes")
            fh.write(b" " * short)
    return str(path)
