"""Fixtures shared by the test modules."""

import sys

import pytest

from image2ppt._multipart import MultipartBody


def as_sent(kwargs):
    """A submission's call, in the shape a fake session can assert on.

    The client streams its multipart body (``data=`` a ``MultipartBody``). Fakes
    never read it — that is what the real-socket tests are for — so this lays it
    back out as ``requests`` would have been handed it: ``files`` as
    ``("files", (filename, bytes-or-path, mime))`` entries, ``data`` as the form
    fields, and ``headers`` without the ``Content-Type`` the body brings.
    """
    body = kwargs.get("data")
    if not isinstance(body, MultipartBody):
        return kwargs
    kwargs = dict(kwargs)
    kwargs["data"] = dict(body.fields)
    kwargs["files"] = [("files", (name, source, mime)) for name, source, mime, _ in body.files]
    headers = dict(kwargs.get("headers") or {})
    if headers.get("Content-Type") == body.content_type:
        del headers["Content-Type"]
    kwargs["headers"] = headers
    return kwargs


@pytest.fixture
def no_sleep(monkeypatch):
    """Record the client's sleeps instead of taking them; returns the list of waits."""
    slept = []
    monkeypatch.setattr("image2ppt.client.time.sleep", slept.append)
    return slept


@pytest.fixture
def no_renderer(monkeypatch):
    """Hide the optional PDF renderer, as if ``image2ppt[pdf]`` were not installed.

    The test environment has it (it is in the dev group), so every test that is
    about behaviour *without* it has to say so.
    """
    monkeypatch.setitem(sys.modules, "pypdfium2", None)
