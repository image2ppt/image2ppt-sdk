"""The multipart body of a submission, streamed rather than built in memory.

``requests`` can build a multipart body itself (``files=``), but it builds the whole
thing as one ``bytes`` object, and that has two costs at these sizes. Memory: a
second copy of up to 200MB. And time: the HTTP library hands a ``bytes`` body to the
socket in a single ``sendall``, and since Python 3.5 a socket timeout bounds the
*whole* of a ``sendall`` — so the upload had to be finished within the client's
``timeout`` (60 seconds by default), however steadily it was moving. A 200MB upload
needed better than 3MB/s.

This body is a file-like object instead. ``requests`` takes its length from
``len()`` and sends it with that ``Content-Length``; the HTTP library reads it a
block at a time and hands each block to the socket separately, so ``timeout`` bounds
how long one block may take — a stalled upload is still noticed, a slow one that
keeps moving is not cut off. PDFs are read from disk as they go out.

The bytes on the wire are what ``requests`` used to produce: form fields first, then
the files, each part's headers rendered by the same ``urllib3`` code.
"""

from __future__ import annotations

import binascii
import os
from typing import Dict, Iterator, List, Optional, Sequence, Tuple, Union

from urllib3.fields import RequestField

from .errors import Image2PPTError

#: Size of the pieces the body is produced in.
_PIECE_BYTES = 64 * 1024

#: A file part: its name, its bytes (an image) or the path to read them from (a
#: PDF), its MIME type, and its exact size.
FilePart = Tuple[str, Union[bytes, str], str, int]


def _file_changed(path: str, measured: int, actual: Optional[int]) -> Image2PPTError:
    now = "unreadable" if actual is None else f"{actual} bytes"
    return Image2PPTError(
        f"{path!r} changed while it was being uploaded: {measured} bytes when it was "
        f"measured, {now} now",
        code="FILE_CHANGED",
    )


class MultipartBody:
    """A ``multipart/form-data`` body to pass as ``data=``, with ``content_type``.

    ``fields`` and ``files`` are kept as given, so what a body carries can be looked
    at without reading it.

    Single use: build a fresh one for each attempt.
    """

    def __init__(self, fields: Dict[str, str], files: Sequence[FilePart]) -> None:
        self.fields = dict(fields)
        self.files: List[FilePart] = list(files)
        boundary = binascii.hexlify(os.urandom(16)).decode("ascii")
        self.content_type = f"multipart/form-data; boundary={boundary}"
        self._delimiter = f"--{boundary}\r\n".encode("latin-1")
        self._trailer = f"--{boundary}--\r\n".encode("latin-1")

        # Every part as (headers, contents): a field's value, an image's bytes, or a
        # PDF's (path, size).
        self._parts: List[Tuple[bytes, Union[bytes, Tuple[str, int]]]] = []
        for name, value in self.fields.items():
            field = RequestField(name=name, data=value)
            field.make_multipart()
            self._parts.append((self._head(field), str(value).encode("utf-8")))
        for filename, source, mime, size in self.files:
            field = RequestField(name="files", data=b"", filename=filename)
            field.make_multipart(content_type=mime)
            contents = source if isinstance(source, bytes) else (source, size)
            self._parts.append((self._head(field), contents))

        self._length = len(self._trailer) + sum(
            len(head) + (len(body) if isinstance(body, bytes) else body[1]) + 2
            for head, body in self._parts
        )
        self._pieces = self._produce()
        self._piece = b""
        self._offset = 0

    def _head(self, field: RequestField) -> bytes:
        return self._delimiter + field.render_headers().encode("utf-8")

    def __len__(self) -> int:
        return self._length

    def __iter__(self) -> Iterator[bytes]:
        return self._pieces

    def read(self, size: int = -1) -> bytes:
        """Up to ``size`` bytes (all that is left if ``size`` is negative); ``b""`` at
        the end."""
        out: List[bytes] = []
        wanted = size
        while wanted != 0:
            if self._offset >= len(self._piece):
                piece = next(self._pieces, None)
                if piece is None:
                    break
                self._piece, self._offset = piece, 0
            end = len(self._piece) if wanted < 0 else min(len(self._piece), self._offset + wanted)
            out.append(self._piece[self._offset : end])
            if wanted > 0:
                wanted -= end - self._offset
            self._offset = end
        return b"".join(out)

    def close(self) -> None:
        """Release a PDF left open by an upload that stopped partway."""
        self._pieces.close()

    def _produce(self) -> Iterator[bytes]:
        for head, body in self._parts:
            yield head
            if isinstance(body, bytes):
                for at in range(0, len(body), _PIECE_BYTES):
                    yield body[at : at + _PIECE_BYTES]
            else:
                yield from self._read_file(*body)
            yield b"\r\n"
        yield self._trailer

    @staticmethod
    def _read_file(path: str, size: int) -> Iterator[bytes]:
        """Exactly ``size`` bytes of ``path`` — the size ``Content-Length`` and the
        limits were worked out from. A file that shrank, grew or went away since is an
        error rather than a body that contradicts its own header.

        Raised as this SDK's own error, never as an ``OSError``: the HTTP library
        reads ``OSError`` as a broken connection, and the upload would be retried
        instead of the caller being told.
        """
        sent = 0
        try:
            with open(path, "rb") as handle:
                while sent < size:
                    piece = handle.read(min(_PIECE_BYTES, size - sent))
                    if not piece:
                        break
                    sent += len(piece)
                    yield piece
        except OSError as exc:
            raise _file_changed(path, size, None) from exc
        if sent != size:
            raise _file_changed(path, size, sent)
        try:
            after = os.path.getsize(path)
        except OSError:
            after = None
        if after != size:
            raise _file_changed(path, size, after)
