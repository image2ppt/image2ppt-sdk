"""How long a submission waits: for the answer, and while its body is being sent.

Once a submission has been sent, the service may take minutes before it answers — it
downloads every link of ``submit_urls`` first, and the answer to a
large upload can take minutes too. Nothing moves on the connection
meanwhile, so the client's ordinary ``timeout`` would give up on requests that are
going fine. That wait gets at least ``_SUBMIT_ANSWER_MIN_TIMEOUT`` seconds.

Sending the body is a different matter: a 200MB upload over a slow link can take half
an hour, and must not be cut off for taking long — but one that stalls should still
be noticed after the ordinary ``timeout``. ``requests`` bounds each write of the body
with the *connect* half of a ``(connect, read)`` timeout, and only the wait for the
answer with the read half, which is what these tests pin — the last two against a
real socket, since that split is the HTTP library's behaviour, not this client's.
Mirrors the Node SDK's submit-timeouts tests.
"""

from __future__ import annotations

import os
import socket
import threading
import time
from typing import List, Tuple

import pytest
from PIL import Image

from image2ppt import APITimeoutError, Image2PPTClient, Image2PPTError
from image2ppt._multipart import MultipartBody
from image2ppt.client import _SUBMIT_ANSWER_MIN_TIMEOUT

from test_api_1_3 import FakeSession, created


def test_the_answer_floor_covers_the_services_longest_wait():
    assert _SUBMIT_ANSWER_MIN_TIMEOUT == 900.0


def test_an_upload_waits_for_its_answer_on_the_floor_and_sends_on_the_client_timeout(tmp_path):
    pdf = tmp_path / "a.pdf"
    pdf.write_bytes(b"%PDF-1.4 fake")
    session = FakeSession(created())
    client = Image2PPTClient("i2p_live_test", session=session, timeout=30)

    client.submit([str(pdf)])

    assert session.calls[0][2]["timeout"] == (30, 900.0)


def test_a_client_timeout_longer_than_the_floor_is_kept_for_both_halves():
    session = FakeSession(created())
    client = Image2PPTClient("i2p_live_test", session=session, timeout=1200)

    client.submit_urls(["https://example.com/a.png"])

    assert session.calls[0][2]["timeout"] == (1200, 1200)


# --------------------------------------------------------------------------- #
# Over a real socket
# --------------------------------------------------------------------------- #
CLIENT_TIMEOUT = 0.5


class Server:
    """A small HTTP server on 127.0.0.1 that answers every POST with a 201.

    ``answer_after``: seconds of quiet between the body being in and the answer.
    ``sip``: seconds to pause after each 32KB read — a slow but moving link.
    ``read_body``: False for a receiver that takes the headers and then nothing more.
    """

    def __init__(self, answer_after=0.0, sip=0.0, read_body=True):
        self.answer_after = answer_after
        self.sip = sip
        self.read_body = read_body
        self.received: List[Tuple[bytes, bytes]] = []  # (head, body)
        self._stop = threading.Event()
        self._held: List[socket.socket] = []
        self._listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        # A small receive buffer (accepted sockets inherit it), so a receiver that
        # reads slowly, or not at all, pushes back on the sender within kilobytes.
        self._listener.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 64 * 1024)
        self._listener.bind(("127.0.0.1", 0))
        self._listener.listen(4)
        # Polled, so that closing down is the only thing that ends a connection.
        self._listener.settimeout(0.1)
        self.base_url = f"http://127.0.0.1:{self._listener.getsockname()[1]}"
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        self._thread.join(5)
        for conn in self._held:
            conn.close()
        self._listener.close()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._listener.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            conn.settimeout(None)
            if not self.read_body:
                self._held.append(conn)  # the client resends; hold every attempt
                continue
            with conn:
                self._answer(conn)

    def _answer(self, conn: socket.socket) -> None:
        data = b""
        while b"\r\n\r\n" not in data:
            part = conn.recv(65536)
            if not part:
                return
            data += part
        head, _, body = data.partition(b"\r\n\r\n")
        length = 0
        for line in head.split(b"\r\n")[1:]:
            name, _, value = line.partition(b":")
            if name.strip().lower() == b"content-length":
                length = int(value.strip())
        while len(body) < length:
            part = conn.recv(32 * 1024)
            if not part:
                return
            body += part
            if self.sip:
                time.sleep(self.sip)
        self.received.append((head, body))
        time.sleep(self.answer_after)
        reply = b'{"jobId": "job_wire", "status": "pending"}'
        conn.sendall(
            b"HTTP/1.1 201 Created\r\nContent-Type: application/json\r\n"
            + f"Content-Length: {len(reply)}\r\nConnection: close\r\n\r\n".encode()
            + reply
        )


@pytest.fixture
def serve():
    servers: List[Server] = []

    def start(**kwargs) -> Server:
        server = Server(**kwargs)
        servers.append(server)
        return server

    yield start
    for server in servers:
        server.close()


def pdf_of(tmp_path, size: int, name: str = "a.pdf") -> str:
    path = tmp_path / name
    path.write_bytes(b"%PDF-1.4 " + bytes(range(256)) * (size // 256))
    return str(path)


def test_the_streamed_body_arrives_whole_and_matches_its_content_length(serve, tmp_path):
    server = serve()
    image = tmp_path / "a.png"
    Image.new("RGB", (40, 30), (20, 40, 60)).save(image)
    pdf = pdf_of(tmp_path, 300_000)
    client = Image2PPTClient("i2p_live_test", base_url=server.base_url)

    job = client.submit([str(image), pdf], pages="1-2", name="Q\u00e9")

    assert job.job_id == "job_wire"
    head, body = server.received[0]
    headers = head.decode("latin-1").lower()
    assert "transfer-encoding" not in headers
    assert f"content-length: {len(body)}" in headers
    text = body.decode("latin-1")
    assert 'name="pages"\r\n\r\n1-2\r\n' in text
    assert 'filename="a.png"' in text and "Content-Type: image/png" in text
    assert 'filename="a.pdf"' in text and "Content-Type: application/pdf" in text
    assert open(pdf, "rb").read() in body
    assert "Q\u00e9".encode("utf-8") in body


def test_a_slow_but_moving_upload_runs_past_the_client_timeout(serve, tmp_path):
    # 4MB taken 32KB at a time with a pause after each: several client timeouts
    # end to end, never one without data moving. Sending the body in one piece
    # bounded the whole upload by ``timeout``, and this is what that cut off.
    server = serve(sip=0.01)
    pdf = pdf_of(tmp_path, 4 * 1024 * 1024)
    client = Image2PPTClient("i2p_live_test", base_url=server.base_url, timeout=CLIENT_TIMEOUT)

    started = time.monotonic()
    job = client.submit([pdf])

    assert job.job_id == "job_wire"
    assert time.monotonic() - started > 2 * CLIENT_TIMEOUT
    assert len(server.received) == 1  # one attempt, not a retry that got lucky


def test_a_slow_answer_after_the_upload_is_waited_for(serve, tmp_path):
    # Three times the client's own timeout, all of it after the body is in.
    server = serve(answer_after=3 * CLIENT_TIMEOUT)
    pdf = pdf_of(tmp_path, 200_000)
    client = Image2PPTClient("i2p_live_test", base_url=server.base_url, timeout=CLIENT_TIMEOUT)

    started = time.monotonic()
    job = client.submit([pdf])

    assert job.job_id == "job_wire"
    assert time.monotonic() - started >= 3 * CLIENT_TIMEOUT
    assert len(server.received) == 1


def test_an_upload_nothing_is_taking_any_more_is_given_up_on_the_client_timeout(
    serve, tmp_path, no_sleep
):
    server = serve(read_body=False)
    # Far more than the socket buffers on both ends can hold, so the send blocks.
    pdf = pdf_of(tmp_path, 32 * 1024 * 1024)
    client = Image2PPTClient("i2p_live_test", base_url=server.base_url, timeout=CLIENT_TIMEOUT)

    started = time.monotonic()
    with pytest.raises(APITimeoutError):
        client.submit([pdf])

    # Three attempts, each given up on after about one client timeout — nowhere near
    # the 900 seconds the answer may take.
    assert time.monotonic() - started < 15


# --------------------------------------------------------------------------- #
# The streamed body itself
# --------------------------------------------------------------------------- #
@pytest.mark.parametrize("change", ["shrink", "grow", "delete"])
def test_a_pdf_that_changes_while_it_is_sent_is_an_sdk_error_not_a_dropped_connection(
    tmp_path, change
):
    """An ``OSError`` here would be read by the HTTP library as a broken connection
    and the upload retried; a body that contradicts its ``Content-Length`` would hang
    or truncate. Neither: the caller hears that the file changed."""
    pdf = pdf_of(tmp_path, 200_000)
    size = os.path.getsize(pdf)
    body = MultipartBody({}, [("a.pdf", pdf, "application/pdf", size)])
    body.read(100)  # the upload has started
    if change == "shrink":
        os.truncate(pdf, size // 2)
    elif change == "grow":
        with open(pdf, "ab") as handle:
            handle.write(b"x" * 1000)
    else:
        os.remove(pdf)

    with pytest.raises(Image2PPTError) as exc:
        while body.read(8192):
            pass
    assert exc.value.code == "FILE_CHANGED"
    assert not isinstance(exc.value, OSError)


def test_the_body_reads_back_exactly_its_length_in_any_block_size(tmp_path):
    pdf = pdf_of(tmp_path, 150_000)
    parts = [("b.png", b"\x89PNG" + b"y" * 70_000, "image/png", 70_004)]
    parts.append(("a.pdf", pdf, "application/pdf", os.path.getsize(pdf)))
    whole = MultipartBody({"pages": "1"}, parts).read()
    for block in (1, 8192, 65536, 10**9):
        body = MultipartBody({"pages": "1"}, parts)
        pieces = []
        while True:
            piece = body.read(block)
            if not piece:
                break
            pieces.append(piece)
        assert len(b"".join(pieces)) == len(body) == len(whole)
