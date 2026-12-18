"""Linux's background service (`mor-helper serve`): Mor's helper for Firefox builds that can't start it themselves.

Firefox from a snap (Ubuntu's own) or from Flathub runs in a sandbox that won't start a native messaging host, but
it may open a WebSocket to this computer. So the service waits on 127.0.0.1:PORT, and for each connection from Mor's
extension starts an ordinary helper (`python -m mor_helper`, host.py) and passes the messages through: WebSocket
text frames one way, native messaging's 4-byte length + JSON the other. The helper therefore lives, works and ends
exactly as when Firefox starts it: when the extension lets the connection go, its helper ends, tunnel and all.

Only Mor's extension gets in: the connection must come from Firefox (an Origin of moz-extension://, which no web
page can send) and from a program of the same user (the socket's owner in /proc/net/tcp), else it is refused.
"""
import base64
import hashlib
import logging
import os
import socket
import struct
import subprocess
import sys
import threading

from mor_helper import paths

PORT = 48613  # (extension/background/helper-port.js has the same)
HOST = "127.0.0.1"
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"  # RFC 6455's, for Sec-WebSocket-Accept
MAX_MESSAGE = 64 * 1024 * 1024  # the extension's biggest messages (a report's playlists) are well under 1 MB
HANDSHAKE_S = 10
HEAD_BYTES = 16 * 1024
STOP_S = 5  # a helper whose connection ended gets this long to end by itself, as Firefox gives it
log = logging.getLogger("mor.service")


def accept_key(key):
    return base64.b64encode(hashlib.sha1((key + GUID).encode("ascii")).digest()).decode("ascii")


def parse_request(head):
    """(path, {header: value}) of an HTTP request's head (lower-case names), or None if it isn't one."""
    try:
        lines = head.decode("latin-1").split("\r\n")
        method, path, _ = lines[0].split(" ", 2)
    except (UnicodeDecodeError, ValueError):
        return None
    if method != "GET":
        return None
    headers = {}
    for line in lines[1:]:
        name, sep, value = line.partition(":")
        if sep:
            headers[name.strip().lower()] = value.strip()
    return path, headers


def refusal(headers):
    """Why a WebSocket request is refused (None: it's Mor's extension asking properly)."""
    if "websocket" not in headers.get("upgrade", "").lower() or not headers.get("sec-websocket-key"):
        return "not a WebSocket request"
    if not headers.get("origin", "").startswith("moz-extension://"):
        return f"not from Firefox's extension (origin {headers.get('origin', 'none')!r})"
    return None


def _hex_address(host, port, family):
    """An address as /proc/net/tcp writes it: the IP's bytes in the machine's order, then the port, in hex."""
    packed = socket.inet_pton(family, host)
    if family == socket.AF_INET:
        ip = packed[::-1].hex().upper()  # (one 32-bit word, little-endian on x86 and ARM)
    else:  # four 32-bit words, each little-endian
        ip = "".join(packed[i:i + 4][::-1].hex().upper() for i in range(0, 16, 4))
    return f"{ip}:{port:04X}"


def socket_owner(peer, local, tables=None):
    """The user id owning the other end of a connection to this service (its local end at `peer`, connected to
    `local`), from /proc/net/tcp; None if it isn't listed."""
    tables = tables if tables is not None else _proc_tables()
    want = {(_hex_address(peer[0], peer[1], socket.AF_INET), _hex_address(local[0], local[1], socket.AF_INET))}
    for text in tables:
        for line in text.splitlines()[1:]:
            fields = line.split()
            if len(fields) > 7 and (fields[1], fields[2]) in want:
                return int(fields[7])
    return None


def _proc_tables():
    tables = []
    for name in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(name, encoding="ascii") as file:
                tables.append(file.read())
        except OSError:
            pass
    return tables


def same_user(peer, local):
    if not hasattr(os, "getuid"):
        return True  # (no users to tell apart: the service runs only on Linux)
    return socket_owner(peer, local) == os.getuid()


# WebSocket frames (RFC 6455): the extension's are masked, the service's are not

def read_exact(sock, size):
    data = b""
    while len(data) < size:
        more = sock.recv(min(size - len(data), 1 << 20))
        if not more:
            return None
        data += more
    return data


def read_frame(sock):
    """(fin, opcode, payload) of the next frame, or None once the connection is gone or broken."""
    head = read_exact(sock, 2)
    if head is None:
        return None
    fin, opcode, masked, size = head[0] & 0x80, head[0] & 0x0F, head[1] & 0x80, head[1] & 0x7F
    if size == 126:
        more = read_exact(sock, 2)
        size = None if more is None else struct.unpack(">H", more)[0]
    elif size == 127:
        more = read_exact(sock, 8)
        size = None if more is None else struct.unpack(">Q", more)[0]
    if size is None or size > MAX_MESSAGE or not masked:
        return None
    mask = read_exact(sock, 4)
    payload = read_exact(sock, size) if mask is not None else None
    if payload is None:
        return None
    payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload)) if size < 4096 else _unmask(payload, mask)
    return bool(fin), opcode, payload


def _unmask(payload, mask):
    whole = int.from_bytes(mask * (len(payload) // 4 + 1), "little")
    return (int.from_bytes(payload, "little") ^ (whole & ((1 << (8 * len(payload))) - 1))).to_bytes(len(payload), "little")


def frame(opcode, payload):
    size = len(payload)
    if size < 126:
        head = struct.pack(">BB", 0x80 | opcode, size)
    elif size < 1 << 16:
        head = struct.pack(">BBH", 0x80 | opcode, 126, size)
    else:
        head = struct.pack(">BBQ", 0x80 | opcode, 127, size)
    return head + payload


class Connection:
    """One connection from the extension, and the helper that serves it."""

    def __init__(self, sock, command):
        self.sock, self.command = sock, command
        self.send_lock = threading.Lock()
        self.child = None

    def send(self, opcode, payload):
        with self.send_lock:
            self.sock.sendall(frame(opcode, payload))

    def serve(self):
        try:
            self.child = subprocess.Popen(self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                          stderr=subprocess.DEVNULL)
        except OSError as error:
            log.error("service: the helper couldn't start: %s", error)
            self._close(1011, b"helper couldn't start")
            return
        out = threading.Thread(target=self._from_helper, daemon=True)
        out.start()
        try:
            self._to_helper()
        finally:
            self._end_child_input()
            out.join(STOP_S)
            self._end_child()
            try:
                self.sock.close()
            except OSError:
                pass

    def _to_helper(self):
        """The extension's messages, into the helper's stdin, until either side ends."""
        parts = []
        while True:
            got = read_frame(self.sock)
            if got is None:
                return
            fin, opcode, payload = got
            if opcode == 0x8:  # close
                self._close(1000, b"")
                return
            if opcode == 0x9:  # ping
                self.send(0xA, payload)
                continue
            if opcode == 0xA:
                continue
            if opcode in (0x1, 0x2, 0x0):
                parts.append(payload)
                if sum(map(len, parts)) > MAX_MESSAGE:
                    self._close(1009, b"message too big")
                    return
                if fin:
                    message, parts = b"".join(parts), []
                    try:
                        self.child.stdin.write(struct.pack("<I", len(message)) + message)
                        self.child.stdin.flush()
                    except (OSError, ValueError):
                        return  # (the helper has ended: _from_helper closes the connection)
            else:
                self._close(1002, b"")
                return

    def _from_helper(self):
        """The helper's messages, out to the extension; its end closes the connection."""
        out = self.child.stdout
        try:
            while True:
                head = out.read(4)
                if len(head) < 4:
                    break
                body = out.read(struct.unpack("<I", head)[0])
                self.send(0x1, body)
        except (OSError, ValueError):
            pass
        self._close(1000, b"")

    def _close(self, code, reason):
        try:
            self.send(0x8, struct.pack(">H", code) + reason)
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def _end_child_input(self):
        """As Firefox does when it lets a helper go: its stdin closes, ..."""
        try:
            self.child.stdin.close()
        except OSError:
            pass

    def _end_child(self):
        """... it gets STOP_S to end, then it's killed."""
        try:
            self.child.wait(STOP_S)
        except subprocess.TimeoutExpired:
            self.child.kill()
            self.child.wait()
        self.child.stdout.close()


def handshake(sock, is_same_user=same_user):
    """Read and answer the WebSocket request; True if the connection is Mor's extension's and now open."""
    sock.settimeout(HANDSHAKE_S)
    head = b""
    while b"\r\n\r\n" not in head:
        more = sock.recv(1024)
        if not more or len(head) > HEAD_BYTES:
            return False
        head += more
    sock.settimeout(None)
    request = parse_request(head.split(b"\r\n\r\n", 1)[0])
    why = "not an HTTP request" if request is None else refusal(request[1])
    if why is None and not is_same_user(sock.getpeername()[:2], sock.getsockname()[:2]):
        why = "from another user's program"
    if why:
        log.warning("service: refused a connection: %s", why)
        sock.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        return False
    sock.sendall(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                  f"Sec-WebSocket-Accept: {accept_key(request[1]['sec-websocket-key'])}\r\n\r\n").encode("ascii"))
    return True


def helper_command():
    return [sys.executable, "-m", "mor_helper"]


def handle(sock, command, is_same_user=same_user):
    try:
        if handshake(sock, is_same_user):
            Connection(sock, command).serve()
            return
    except OSError as error:
        log.warning("service: a connection broke: %s", error)
    try:
        sock.close()
    except OSError:
        pass


def listen(port=PORT):
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((HOST, port))
    server.listen(8)
    return server


def serve(server, command=None, is_same_user=same_user):
    command = command or helper_command()
    while True:
        try:
            sock, _ = server.accept()
        except OSError:  # (the listening socket was closed: the service is ending)
            return
        threading.Thread(target=handle, args=(sock, command, is_same_user), daemon=True).start()


def main():
    folder = paths.local()
    folder.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(filename=folder / "service.log", level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")
    try:
        server = listen()
    except OSError as error:
        log.error("service: can't listen on %s:%s: %s", HOST, PORT, error)
        print(f"Mor's helper service can't listen on {HOST}:{PORT}: {error}", file=sys.stderr)
        return 1
    log.info("service: listening on %s:%s", HOST, PORT)
    try:
        serve(server)
    except KeyboardInterrupt:
        return 0
