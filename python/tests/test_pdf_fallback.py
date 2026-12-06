"""The optional PDF renderer: rendering a PDF too large to send into page images.

Real PDFs, generated per test (``pdfgen.write_pdf``) and grown to the real caps with
a sparse hole, so the sizes here are the real 200MB ones and nothing large is ever
written to disk. The matching Node tests live in
``typescript/test/pdf-fallback.test.ts`` and pin the same cases: on the same input,
both clients must send the same files with the same ``pages``.
"""

from __future__ import annotations

import io
import sys

import pytest
from PIL import Image

from image2ppt import (
    MAX_PAGES_PER_JOB,
    MAX_PDF_FILE_BYTES,
    MAX_UPLOAD_BYTES,
    Image2PPTError,
    InvalidFileError,
    PagesOutOfRangeError,
    TooManySlidesError,
)
from image2ppt._pages import format_pages, pages_per_file, parse_pages
from image2ppt._pdf_render import RENDER_LONG_EDGE, RenderablePdf, load_renderer, render_size

from pdfgen import write_pdf
from test_client import FakeResponse, client_and_session, exploding_handler, png_bytes

MB = 1024 * 1024
PORTRAIT = (612, 792, 0)


def accepted(*_args, **_kwargs):
    return FakeResponse(201, {"jobId": "j", "status": "pending"})


def sent(session, index=0):
    """(filenames, pages field) of the ``index``-th POST."""
    call = [c for c in session.calls if c[0] == "POST"][index]
    return [entry[1][0] for entry in call[2]["files"]], call[2]["data"].get("pages")


def sent_payloads(session, index=0):
    call = [c for c in session.calls if c[0] == "POST"][index]
    return [entry[1][1] for entry in call[2]["files"]]


def image(tmp_path, name):
    path = tmp_path / name
    path.write_bytes(png_bytes())
    return str(path)


# --------------------------------------------------------------------------- #
# The pixel size of a rendered page — identical in both SDKs
# --------------------------------------------------------------------------- #
@pytest.mark.parametrize(
    "points, pixels",
    [
        ((612, 792), (1545, 2000)),  # US Letter portrait
        ((792, 612), (2000, 1545)),
        ((842, 595), (2000, 1413)),  # A4 landscape
        ((960, 540), (2000, 1125)),  # 16:9 slide
        ((100, 100), (2000, 2000)),  # small pages are scaled up, as the API does
        ((2000, 1000.5), (2000, 1001)),  # half rounds up, not to even
        ((0.5, 1000), (1, 2000)),  # never zero
    ],
)
def test_render_size(points, pixels):
    assert render_size(*points) == pixels


def test_a_renderer_that_cannot_start_is_an_sdk_error(monkeypatch):
    """Installed but unable to load: an SDK error that says so, not "not installed"
    and not the raw platform error. Mirrors pdf-renderer-broken.test.ts."""
    import builtins

    real_import = builtins.__import__

    def broken(name, *args, **kwargs):
        if name == "pypdfium2":
            raise OSError("cannot load library 'libpdfium'")
        return real_import(name, *args, **kwargs)

    monkeypatch.delitem(sys.modules, "pypdfium2", raising=False)
    monkeypatch.setattr(builtins, "__import__", broken)
    with pytest.raises(Image2PPTError) as exc:
        load_renderer()
    assert "pypdfium2" in exc.value.message
    assert "could not be loaded" in exc.value.message


def test_pages_render_at_the_long_edge_including_rotated_ones(tmp_path):
    path = write_pdf(tmp_path / "doc.pdf", [PORTRAIT, (612, 792, 90), (842, 595, 0)])
    with RenderablePdf(load_renderer(), path) as doc:
        assert doc.page_count == 3
        sizes = []
        for page in (1, 2, 3):
            with Image.open(io.BytesIO(doc.render_png(page))) as img:
                assert img.mode == "RGB"
                sizes.append(img.size)
    assert sizes == [(1545, 2000), (2000, 1545), (2000, 1413)]
    assert max(max(size) for size in sizes) == RENDER_LONG_EDGE


# --------------------------------------------------------------------------- #
# Resolving a page selection across files
# --------------------------------------------------------------------------- #
def test_pages_per_file_follows_the_end_to_end_numbering():
    # image (1), 3-page PDF (2-4), 2-page PDF (5-6), image (7)
    counts = [1, 3, 2, 1]
    assert pages_per_file(parse_pages("1,3-5,7"), counts) == [[1], [2, 3], [1], [1]]
    assert pages_per_file(parse_pages("2-4"), counts) == [[], [1, 2, 3], [], []]
    assert pages_per_file(parse_pages("4,2,2-3"), counts) == [[], [1, 2, 3], [], []]


def test_format_pages():
    assert format_pages([1, 2, 3, 4, 6]) == "1-4,6"
    assert format_pages([2]) == "2"
    assert format_pages([1, 3, 5, 6]) == "1,3,5-6"


# --------------------------------------------------------------------------- #
# Without the renderer: exactly the old behaviour, with a hint
# --------------------------------------------------------------------------- #
def test_without_the_renderer_an_oversized_pdf_is_refused_with_a_hint(tmp_path, no_renderer):
    big = write_pdf(tmp_path / "big.pdf", [PORTRAIT], pad_to=MAX_PDF_FILE_BYTES + 1)
    client, session = client_and_session(exploding_handler)

    with pytest.raises(InvalidFileError) as exc:
        client.submit([big])

    assert exc.value.code == "INVALID_FILE"
    assert 'pip install "image2ppt[pdf]"' in exc.value.message
    assert session.calls == []


def test_without_the_renderer_too_much_in_total_is_refused_with_a_hint(tmp_path, no_renderer):
    a = write_pdf(tmp_path / "a.pdf", [PORTRAIT], pad_to=120 * MB)
    b = write_pdf(tmp_path / "b.pdf", [PORTRAIT], pad_to=120 * MB)
    client, session = client_and_session(exploding_handler)

    with pytest.raises(InvalidFileError) as exc:
        client.submit([a, b])

    assert exc.value.code == "PAYLOAD_TOO_LARGE"
    assert "image2ppt[pdf]" in exc.value.message
    assert session.calls == []


# --------------------------------------------------------------------------- #
# With the renderer
# --------------------------------------------------------------------------- #
def test_a_pdf_that_fits_is_never_rendered(tmp_path, monkeypatch):
    """Exported PDFs are vector and far smaller than their pages as images:
    rendering one that fits would only make the upload bigger."""
    doc = write_pdf(tmp_path / "doc.pdf", [PORTRAIT, PORTRAIT], pad_to=150 * MB)
    monkeypatch.setattr("image2ppt.client.RenderablePdf", None)  # any use would fail
    client, session = client_and_session(accepted)

    client.submit([doc])

    assert sent(session) == (["doc.pdf"], None)


def test_a_pdf_over_its_cap_is_sent_as_page_images(tmp_path):
    big = write_pdf(tmp_path / "big.pdf", [PORTRAIT, (612, 792, 90)], pad_to=MAX_PDF_FILE_BYTES + 1)
    client, session = client_and_session(accepted)

    client.submit([big])

    names, pages = sent(session)
    assert names == ["big-page-1.png", "big-page-2.png"]
    assert pages is None
    sizes = [Image.open(io.BytesIO(p)).size for p in sent_payloads(session)]
    assert sizes == [(1545, 2000), (2000, 1545)]


def test_too_much_in_total_renders_the_largest_pdf_only(tmp_path):
    img = image(tmp_path, "cover.png")
    a = write_pdf(tmp_path / "a.pdf", [PORTRAIT] * 3, pad_to=190 * MB)
    b = write_pdf(tmp_path / "b.pdf", [PORTRAIT], pad_to=11 * MB)
    client, session = client_and_session(accepted)

    client.submit([img, b, a])

    names, pages = sent(session)
    assert names == ["cover.png", "b.pdf", "a-page-1.png", "a-page-2.png", "a-page-3.png"]
    assert pages is None


def test_equal_sizes_render_the_earlier_pdf_and_stop_once_it_fits(tmp_path):
    a = write_pdf(tmp_path / "a.pdf", [PORTRAIT], pad_to=101 * MB)
    b = write_pdf(tmp_path / "b.pdf", [PORTRAIT], pad_to=101 * MB)
    client, session = client_and_session(accepted)

    client.submit([a, b])

    assert sent(session) == (["a-page-1.png", "b.pdf"], None)


def test_a_selection_is_resolved_on_the_client_and_renumbered(tmp_path):
    """img1 is page 1, a.pdf pages 2-4, b.pdf pages 5-6, img2 page 7. Only a.pdf's
    selected pages are rendered; b.pdf goes as it is, so the selection sent is
    renumbered to what is actually uploaded."""
    img1 = image(tmp_path, "one.png")
    a = write_pdf(tmp_path / "a.pdf", [PORTRAIT] * 3, pad_to=190 * MB)
    b = write_pdf(tmp_path / "b.pdf", [PORTRAIT] * 2, pad_to=11 * MB)
    img2 = image(tmp_path, "two.png")
    client, session = client_and_session(accepted)

    client.submit([img1, a, b, img2], pages="1,3-5,7")

    names, pages = sent(session)
    assert names == ["one.png", "a-page-2.png", "a-page-3.png", "b.pdf", "two.png"]
    # one(1) a-2(2) a-3(3) b.pdf(4-5, only its page 1 selected) two(6)
    assert pages == "1-4,6"


def test_a_file_with_nothing_selected_is_left_out(tmp_path):
    """As the service does: a file none of whose pages are selected is not
    converted, so it is not sent either. When everything sent is selected, no
    pages field is sent at all."""
    img = image(tmp_path, "one.png")
    big = write_pdf(tmp_path / "big.pdf", [PORTRAIT] * 3, pad_to=MAX_PDF_FILE_BYTES + 1)
    small = write_pdf(tmp_path / "small.pdf", [PORTRAIT] * 2)
    client, session = client_and_session(accepted)

    client.submit([img, big, small], pages="2,4")

    assert sent(session) == (["big-page-1.png", "big-page-3.png"], None)


def test_dropping_unselected_files_can_be_enough(tmp_path, monkeypatch):
    """Two 120MB PDFs are too much together, but only one is selected: it fits as
    it is, and nothing is rendered."""
    a = write_pdf(tmp_path / "a.pdf", [PORTRAIT], pad_to=120 * MB)
    b = write_pdf(tmp_path / "b.pdf", [PORTRAIT] * 2, pad_to=120 * MB)
    client, session = client_and_session(accepted)

    def no_render(*_a, **_k):
        raise AssertionError("nothing should be rendered")

    monkeypatch.setattr(client, "_prepare_rendered_page", no_render)
    client.submit([a, b], pages="3")

    assert sent(session) == (["b.pdf"], "2")


def test_the_exact_page_count_is_checked_before_anything_is_rendered(tmp_path, monkeypatch):
    big = write_pdf(
        tmp_path / "big.pdf", [PORTRAIT] * (MAX_PAGES_PER_JOB + 1), pad_to=MAX_PDF_FILE_BYTES + 1
    )
    client, session = client_and_session(exploding_handler)

    def no_render(*_a, **_k):
        raise AssertionError("nothing should be rendered")

    monkeypatch.setattr(client, "_prepare_rendered_page", no_render)
    with pytest.raises(TooManySlidesError) as exc:
        client.submit([big])

    assert f"{MAX_PAGES_PER_JOB + 1} pages" in exc.value.message
    # With a selection of at most the limit, the same PDF is fine.
    client2, session2 = client_and_session(accepted)
    client2.submit([big], pages=f"{MAX_PAGES_PER_JOB + 1}")
    assert sent(session2) == ([f"big-page-{MAX_PAGES_PER_JOB + 1}.png"], None)


def test_a_selection_past_the_end_is_refused_now_that_the_total_is_known(tmp_path):
    big = write_pdf(tmp_path / "big.pdf", [PORTRAIT] * 3, pad_to=MAX_PDF_FILE_BYTES + 1)
    client, session = client_and_session(exploding_handler)

    with pytest.raises(PagesOutOfRangeError) as exc:
        client.submit([big], pages="2-4")

    assert "has 3 pages" in exc.value.message
    assert session.calls == []


def test_still_too_large_after_rendering_everything_is_refused(tmp_path, monkeypatch):
    """Every image, rendered pages included, "compresses" to 30MB: six images are
    180MB, and the 30MB PDF rendered is another 30MB — still over 200MB."""
    heavy = b"x" * (30 * MB)
    monkeypatch.setattr(
        "image2ppt.client.compress_image_for_upload", lambda raw, mime: (heavy, "image/jpeg")
    )
    images = [image(tmp_path, f"p{i}.png") for i in range(6)]
    doc = write_pdf(tmp_path / "doc.pdf", [PORTRAIT], pad_to=30 * MB)
    client, session = client_and_session(exploding_handler)

    with pytest.raises(InvalidFileError) as exc:
        client.submit([*images, doc])

    assert exc.value.code == "PAYLOAD_TOO_LARGE"
    assert "image2ppt[pdf]" not in exc.value.message  # it is installed
    assert session.calls == []


def test_an_unreadable_oversized_pdf_is_an_invalid_pdf(tmp_path):
    path = tmp_path / "broken.pdf"
    with open(path, "wb") as fh:
        fh.write(b"%PDF-1.7\n")  # says it is a PDF; the rest cannot be read as one
        fh.truncate(MAX_PDF_FILE_BYTES + 1)
    client, session = client_and_session(exploding_handler)

    with pytest.raises(InvalidFileError) as exc:
        client.submit([str(path)])

    assert exc.value.code == "INVALID_PDF"
    assert session.calls == []


def test_an_image_over_its_cap_is_refused_before_any_rendering(tmp_path, monkeypatch):
    img = image(tmp_path, "huge.png")
    big = write_pdf(tmp_path / "big.pdf", [PORTRAIT], pad_to=MAX_PDF_FILE_BYTES + 1)
    monkeypatch.setattr(
        "image2ppt.client.compress_image_for_upload",
        lambda raw, mime: (b"x" * (36 * MB), "image/jpeg"),
    )
    client, session = client_and_session(exploding_handler)

    with pytest.raises(InvalidFileError) as exc:
        client.submit([img, big])

    assert "huge.png" in exc.value.message
    assert session.calls == []


def test_the_request_cap_itself_is_unchanged_by_rendering(tmp_path):
    """Exactly 200MB of PDFs fits as it is: nothing rendered."""
    a = write_pdf(tmp_path / "a.pdf", [PORTRAIT], pad_to=MAX_UPLOAD_BYTES // 2)
    b = write_pdf(tmp_path / "b.pdf", [PORTRAIT], pad_to=MAX_UPLOAD_BYTES - MAX_UPLOAD_BYTES // 2)
    client, session = client_and_session(accepted)

    client.submit([a, b])

    assert sent(session) == (["a.pdf", "b.pdf"], None)


# --------------------------------------------------------------------------- #
# submit_all / convert_all
# --------------------------------------------------------------------------- #
def test_submit_all_batches_the_pages_of_an_oversized_pdf_as_images(tmp_path):
    img = image(tmp_path, "cover.png")
    big = write_pdf(tmp_path / "big.pdf", [PORTRAIT] * 3, pad_to=MAX_PDF_FILE_BYTES + 1)
    small = write_pdf(tmp_path / "small.pdf", [PORTRAIT])
    ids = iter(["a", "b"])
    client, session = client_and_session(
        lambda *a, **k: FakeResponse(201, {"jobId": next(ids), "status": "pending"})
    )

    jobs = client.submit_all([img, big, small])

    assert [job.job_id for job in jobs] == ["a", "b"]
    assert sent(session, 0) == (
        ["cover.png", "big-page-1.png", "big-page-2.png", "big-page-3.png"],
        None,
    )
    assert sent(session, 1) == (["small.pdf"], None)


def test_submit_all_splits_a_long_oversized_pdf_at_the_page_limit(tmp_path):
    big = write_pdf(
        tmp_path / "big.pdf", [PORTRAIT] * (MAX_PAGES_PER_JOB + 2), pad_to=MAX_PDF_FILE_BYTES + 1
    )
    ids = iter(["a", "b"])
    client, session = client_and_session(
        lambda *a, **k: FakeResponse(201, {"jobId": next(ids), "status": "pending"})
    )

    client.submit_all([big])

    first, _ = sent(session, 0)
    second, _ = sent(session, 1)
    assert len(first) == MAX_PAGES_PER_JOB
    assert second == [f"big-page-{MAX_PAGES_PER_JOB + 1}.png", f"big-page-{MAX_PAGES_PER_JOB + 2}.png"]
