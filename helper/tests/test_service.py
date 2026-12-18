"""Linux's background service: the WebSocket door to the helper, for sandboxed Firefox builds (service.py)."""
import base64
import json
import os
import socket
import struct
import sys
import threading
import time
import unittest

from mor_helper import service

# a stand-in helper: answers each native message with {"echo": message}, ends when its stdin closes
ECHO = r"""
import json, struct, sys
i, o = sys.stdin.buffer, sys.stdout.buffer
while True:
    head = i.read(4)
    if len(head) < 4:
        break
    body = i.read(struct.unpack("<I", head)[0])
    out = json.dumps({"echo": json.loads(body)}).encode()
    o.write(struct.pack("<I", len(out)) + out)
    o.flush()
"""
QUIT = "import sys; sys.exit(0)"  # a helper that ends at once


def masked(opcode, payload, fin=True):
    mask = os.urandom(4)
    size = len(payload)
    first = (0x80 if fin else 0) | opcode
    if size < 126:
        head = struct.pack(">BB", first, 0x80 | size)
    elif size < 1 << 16:
        head = struct.pack(">BBH", first, 0x80 | 126, size)
    else:
        head = struct.pack(">BBQ", first, 0x80 | 127, size)
    return head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload))


def read_server_frame(sock):
    head = service.read_exact(sock, 2)
    if head is None:
        return None
    size = head[1] & 0x7F
    if size == 126:
        size = struct.unpack(">H", service.read_exact(sock, 2))[0]
    elif size == 127:
        size = struct.unpack(">Q", service.read_exact(sock, 8))[0]
    return head[0] & 0x0F, service.read_exact(sock, size)


class Served(unittest.TestCase):
    def start(self, code=ECHO, same_user=True):
        server = service.listen(port=0)
        self.addCleanup(server.close)
        threading.Thread(target=service.serve, args=(server, [sys.executable, "-c", code], lambda *_: same_user),
                         daemon=True).start()
        return server.getsockname()[1]

    def open(self, port, origin="moz-extension://4d6f72-0000/"):
        sock = socket.create_connection(("127.0.0.1", port), timeout=10)
        self.addCleanup(sock.close)
        key = base64.b64encode(os.urandom(16)).decode()
        lines = ["GET / HTTP/1.1", f"Host: 127.0.0.1:{port}", "Upgrade: websocket", "Connection: Upgrade",
                 f"Sec-WebSocket-Key: {key}", "Sec-WebSocket-Version: 13"]
        if origin:
            lines.append(f"Origin: {origin}")
        sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        head = b""
        while b"\r\n\r\n" not in head:
            more = sock.recv(1024)
            if not more:
                break
            head += more
        return sock, head.decode("latin-1"), key

    def test_a_message_goes_to_the_helper_and_its_answer_comes_back(self):
        sock, head, key = self.open(self.start())
        self.assertIn("101 Switching Protocols", head)
        self.assertIn(service.accept_key(key), head)
        sock.sendall(masked(0x1, json.dumps({"type": "hello"}).encode()))
        opcode, body = read_server_frame(sock)
        self.assertEqual((opcode, json.loads(body)), (0x1, {"echo": {"type": "hello"}}))

    def test_big_and_split_messages_arrive_whole(self):
        sock, _, _ = self.open(self.start())
        big = {"type": "report", "text": "x" * 200_000}  # (a report's playlists: the 8-byte length)
        sock.sendall(masked(0x1, json.dumps(big).encode()))
        self.assertEqual(json.loads(read_server_frame(sock)[1]), {"echo": big})
        data = json.dumps({"type": "heard", "n": 7}).encode()
        sock.sendall(masked(0x1, data[:5], fin=False) + masked(0x9, b"hi") + masked(0x0, data[5:]))
        self.assertEqual(read_server_frame(sock), (0xA, b"hi"))  # (a ping between the parts is answered)
        self.assertEqual(json.loads(read_server_frame(sock)[1]), {"echo": {"type": "heard", "n": 7}})

    def test_a_helper_that_ends_closes_the_connection(self):
        sock, head, _ = self.open(self.start(code=QUIT))
        self.assertIn("101", head)
        opcode, _ = read_server_frame(sock)
        self.assertEqual(opcode, 0x8)

    def test_closing_the_connection_ends_its_helper(self):
        started = []
        real = service.subprocess.Popen

        def popen(*args, **kwargs):
            started.append(real(*args, **kwargs))
            return started[-1]

        service.subprocess.Popen = popen
        self.addCleanup(setattr, service.subprocess, "Popen", real)
        sock, _, _ = self.open(self.start())
        sock.sendall(masked(0x1, b'{"type":"hello"}'))
        read_server_frame(sock)
        sock.sendall(masked(0x8, struct.pack(">H", 1000)))
        self.assertEqual(read_server_frame(sock)[0], 0x8)
        deadline = time.monotonic() + 10
        while started[0].poll() is None and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertIsNotNone(started[0].poll())

    def test_a_web_page_is_refused(self):
        port = self.start()
        for origin in (None, "https://evil.example", "http://127.0.0.1"):
            sock, head, _ = self.open(port, origin=origin)
            self.assertIn("403", head, origin)

    def test_another_users_program_is_refused(self):
        sock, head, _ = self.open(self.start(same_user=False))
        self.assertIn("403", head)


class Checks(unittest.TestCase):
    def test_accept_key_is_rfc_6455s(self):
        self.assertEqual(service.accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")

    def test_only_a_websocket_from_the_extension_passes(self):
        good = {"upgrade": "websocket", "sec-websocket-key": "k", "origin": "moz-extension://abc"}
        self.assertIsNone(service.refusal(good))
        self.assertIsNotNone(service.refusal({**good, "origin": "https://www.twitch.tv"}))
        self.assertIsNotNone(service.refusal({**good, "upgrade": ""}))
        self.assertIsNone(service.parse_request(b"POST / HTTP/1.1\r\nUpgrade: websocket"))

    def test_the_socket_owner_comes_from_proc_net_tcp(self):
        # Firefox's end 127.0.0.1:51000 -> the service's 127.0.0.1:48613, owned by uid 1000; the service's own end
        # of the same connection (owned by 1000 too) and a stranger's (uid 1001) must not be confused with it
        table = (
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
            "   0: 0100007F:BDE5 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1\n"
            "   1: 0100007F:BDE5 0100007F:C738 01 00000000:00000000 00:00000000 00000000  1000        0 2\n"
            "   2: 0100007F:C739 0100007F:BDE5 01 00000000:00000000 00:00000000 00000000  1001        0 3\n"
            "   3: 0100007F:C738 0100007F:BDE5 01 00000000:00000000 00:00000000 00000000  1000        0 4\n")
        self.assertEqual(service.socket_owner(("127.0.0.1", 51000), ("127.0.0.1", 48613), [table]), 1000)
        self.assertEqual(service.socket_owner(("127.0.0.1", 51001), ("127.0.0.1", 48613), [table]), 1001)
        self.assertIsNone(service.socket_owner(("127.0.0.1", 51002), ("127.0.0.1", 48613), [table]))

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux's /proc")
    def test_this_users_own_connection_is_recognised(self):
        server = service.listen(port=0)
        self.addCleanup(server.close)
        client = socket.create_connection(server.getsockname())
        self.addCleanup(client.close)
        conn, _ = server.accept()
        self.addCleanup(conn.close)
        self.assertTrue(service.same_user(conn.getpeername()[:2], conn.getsockname()[:2]))


if __name__ == "__main__":
    unittest.main()
