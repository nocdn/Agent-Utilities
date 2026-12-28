#!/usr/bin/env python3
"""Carries an SSH connection over HTTPS to the user's self-hosted Agent Utilities server. Used by ssh as its ProxyCommand;
needs only Python 3.7+.

    connect.py https://<server>/ssh/<session>

The Mac sits behind home NAT with macOS Remote Login off and dials out to the Agent Utilities server, so every client
connects to the server over WebSocket (similar to Cloudflare Tunnel or Tailscale SSH). If a proxy on the way doesn't pass
WebSockets, it can fall back to ordinary HTTPS requests; set MAC_SSH_TRANSPORT=websocket to use WebSockets only (or
=requests for plain requests). The usual proxy and certificate settings (HTTPS_PROXY, NO_PROXY, SSL_CERT_FILE,
REQUESTS_CA_BUNDLE, CURL_CA_BUNDLE) are followed. What passes through is SSH, encrypted from end to end.
"""
import base64
import http.client
import os
import select
import signal
import socket
import ssl
import struct
import sys
import threading
import time
import urllib.parse
import urllib.request

WINDOW = 4 * 1024 * 1024  # unacknowledged bytes allowed on the way, in each direction
ACK_EVERY = 256 * 1024
CHUNK = 64 * 1024
UPLOAD_MAX = 1024 * 1024  # bytes in one POST


class Refused(Exception):
    """The server said no, with a message for the agent."""


class Unsupported(Exception):
    """WebSockets don't get through here."""


def certificates():
    context = ssl.create_default_context()
    candidates = [os.environ.get(name) for name in ("SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE")]
    if not context.cert_store_stats()["x509_ca"]:
        candidates += ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"]
    for path in candidates:
        if path and os.path.isfile(path):
            try:
                context.load_verify_locations(path)
            except (OSError, ssl.SSLError):
                pass
    return context


def connection(url, timeout):
    """A connection to the server, through the environment's HTTP proxy if there is one."""
    host, secure = url.hostname, url.scheme == "https"
    port = url.port or (443 if secure else 80)
    proxy = None if urllib.request.proxy_bypass(host) else urllib.request.getproxies().get(url.scheme)
    options = {"timeout": timeout}
    kind = http.client.HTTPConnection
    if secure:
        kind, options["context"] = http.client.HTTPSConnection, certificates()
    if not proxy:
        return kind(host, port, **options)
    via = urllib.parse.urlsplit(proxy if "://" in proxy else "http://" + proxy)
    headers = {}
    if via.username:
        login = "%s:%s" % (urllib.parse.unquote(via.username), urllib.parse.unquote(via.password or ""))
        headers["Proxy-Authorization"] = "Basic " + base64.b64encode(login.encode()).decode()
    tunnel = kind(via.hostname, via.port or 80, **options)
    tunnel.set_tunnel(host, port, headers)
    return tunnel


def quiet():
    """ssh keeps shared connections open in the background; don't hold the agent's error output open with them."""
    null = os.open(os.devnull, os.O_WRONLY)
    os.dup2(null, 2)
    os.close(null)


def explain(message):
    """Ends with a message. ssh throws away what its ProxyCommand prints when connections are shared, but it does show a
    server's reason for hanging up: so say it as an SSH server would (RFC 4253, SSH_MSG_DISCONNECT)."""
    if os.isatty(1):
        sys.exit(message)
    text = " ".join(message.split()).encode()[:380]
    payload = struct.pack("!BII", 1, 11, len(text)) + text + struct.pack("!I", 0)
    padding = 8 - (5 + len(payload)) % 8
    padding += 8 if padding < 4 else 0
    try:
        write_all(b"SSH-2.0-AgentUtilities\r\n" + struct.pack("!IB", 1 + len(payload) + padding, padding) + payload + b"\0" * padding)
        select.select([0], [], [], 1)
        time.sleep(0.2)
    except OSError:
        pass
    sys.exit(1)


def write_all(data):
    view = memoryview(data)
    while view:
        view = view[os.write(1, view):]


class WebSocket:
    def __init__(self, url):
        self.link = connection(url, 20)
        try:
            self.link.request("GET", url.path + "/connect", headers={
                "Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13",
                "Sec-WebSocket-Key": base64.b64encode(os.urandom(16)).decode(),
            })
            self.socket = self.link.sock
            # Read by hand: a response object could swallow the first frames that follow the headers.
            head = b""
            while not head.endswith(b"\r\n\r\n"):
                byte = self.socket.recv(1)
                if not byte or len(head) > 65536:
                    raise Unsupported("no answer")
                head += byte
            lines = head.decode("latin-1").split("\r\n")
            status = int((lines[0].split(" ") + ["", "0"])[1])
            if status != 101:
                length = [int(line.split(":")[1]) for line in lines if line.lower().startswith("content-length:")]
                body = b""
                while length and len(body) < min(length[0], 2000):
                    more = self.socket.recv(2000)
                    if not more:
                        break
                    body += more
                if status in (404, 409, 429, 503) and body and b"<" not in body:
                    raise Refused(body.decode("utf-8", "replace").strip())
                raise Unsupported("HTTP %d" % status)
        except (OSError, ValueError, http.client.HTTPException) as error:
            raise Unsupported(str(error))
        self.input, self.output = bytearray(), bytearray()
        self.socket.setblocking(False)

    def send(self, kind, data):
        """Queues a frame. Clients must mask theirs; XOR over one big number is fast in plain Python."""
        size, mask = len(data), os.urandom(4)
        if size < 126:
            head = struct.pack("!BB", 0x80 | kind, 0x80 | size)
        elif size < 65536:
            head = struct.pack("!BBH", 0x80 | kind, 0x80 | 126, size)
        else:
            head = struct.pack("!BBQ", 0x80 | kind, 0x80 | 127, size)
        pad = (mask * (size // 4 + 1))[:size]
        masked = (int.from_bytes(data, "big") ^ int.from_bytes(pad, "big")).to_bytes(size, "big")
        self.output += head + mask + masked

    def frames(self):
        """Complete frames received so far, as (kind, data)."""
        while len(self.input) >= 2:
            first, size, start = self.input[0], self.input[1] & 0x7F, 2
            if size == 126:
                if len(self.input) < 4:
                    return
                size, start = struct.unpack_from("!H", self.input, 2)[0], 4
            elif size == 127:
                if len(self.input) < 10:
                    return
                size, start = struct.unpack_from("!Q", self.input, 2)[0], 10
            if len(self.input) < start + size:
                return
            data = bytes(self.input[start:start + size])
            del self.input[:start + size]
            yield first & 0x0F, data

    def receive(self):
        """Reads what's there. False at the end of the connection."""
        while True:
            try:
                data = self.socket.recv(CHUNK * 4)
            except (ssl.SSLWantReadError, ssl.SSLWantWriteError, BlockingIOError):
                return True
            except OSError:
                return False
            if not data:
                return False
            self.input += data
            if len(self.input) > WINDOW:
                return True

    def flush(self):
        while self.output:
            try:
                sent = self.socket.send(bytes(self.output[:CHUNK * 4]))
            except (ssl.SSLWantReadError, ssl.SSLWantWriteError, BlockingIOError):
                return True
            except OSError:
                return False
            del self.output[:sent]
        return True

    def run(self):
        quiet()
        sent = acknowledged = received = reported = 0
        reading, heard, pinged = True, time.monotonic(), 0.0
        while True:
            for kind, data in self.frames():
                if kind in (0, 2):
                    write_all(data)
                    received += len(data)
                    if received - reported >= ACK_EVERY:
                        reported = received
                        self.send(1, b"ack:%d" % received)
                elif kind == 1 and data.startswith(b"ack:"):
                    acknowledged = int(data[4:])
                elif kind == 9:
                    self.send(10, data)
                elif kind == 8:
                    if not received and len(data) > 2:
                        raise Refused(data[2:].decode("utf-8", "replace"))
                    return 0
            if not self.flush():
                return 1
            now = time.monotonic()
            if now - heard > 90:
                return 1  # not even a ping got through: the network is gone
            if now - max(heard, pinged) > 25:
                self.send(9, b"")
                pinged = now
            room = reading and sent - acknowledged < WINDOW and len(self.output) < WINDOW
            buffered = getattr(self.socket, "pending", int)()  # decrypted already, so select wouldn't mention it
            readable, _, _ = select.select(
                [self.socket] + ([0] if room else []), [self.socket] if self.output else [], [], 0 if buffered else 5)
            if buffered or self.socket in readable:
                heard = now
                if not self.receive() and not self.input:
                    return 0
            if 0 in readable:
                data = os.read(0, CHUNK)
                if not data:
                    self.send(8, struct.pack("!H", 1000))
                    self.flush()
                    return 0
                self.send(2, data)
                sent += len(data)


class Requests:
    """The same with plain requests: POSTs carry our bytes, long GETs bring the Mac's. Each names its place in the
    stream, so repeating one after a network error is safe."""

    def __init__(self, url):
        self.url = url
        self.links = {}
        status, body = self.request("POST", "/poll", b"", 8)
        if status != 200:
            raise Refused(body.decode("utf-8", "replace").strip()[:500] or "HTTP %d" % status)
        self.path = "/poll/" + body.decode().strip()

    def request(self, method, path, body=None, patience=30):
        """One request on this thread's connection; a broken connection is replaced, for up to `patience` seconds."""
        me, deadline = threading.get_ident(), time.monotonic() + patience
        while True:
            try:
                link = self.links.get(me)
                if link is None:
                    link = self.links[me] = connection(self.url, 45)
                link.request(method, self.url.path + path, body, {"Content-Type": "application/octet-stream"})
                answer = link.getresponse()
                data = answer.read()
                if answer.status not in (502, 504):
                    return answer.status, data
            except (OSError, http.client.HTTPException):
                pass
            link = self.links.pop(me, None)
            if link:
                link.close()
            if time.monotonic() > deadline:
                return 599, b"The server can't be reached right now. Try again in a moment."
            time.sleep(0.5)

    def upload(self):
        """Posts what ssh writes. Another thread keeps reading while a request is on its way, and the next request takes
        all of that: so a far-away server costs one round trip per request, not one per small write."""
        pending, ended, ready = bytearray(), [False], threading.Condition()

        def gather():
            while True:
                with ready:
                    while len(pending) >= UPLOAD_MAX:
                        ready.wait()
                data = os.read(0, CHUNK)
                with ready:
                    pending.extend(data)
                    ended[0] = not data
                    ready.notify_all()
                if not data:
                    return

        threading.Thread(target=gather, daemon=True).start()
        sent = 0
        while True:
            with ready:
                while not pending and not ended[0]:
                    ready.wait()
                data = bytes(pending[:UPLOAD_MAX])
                del pending[:len(data)]
                ready.notify_all()
            if not data:
                self.request("DELETE", self.path)
                os._exit(0)
            if self.request("POST", "%s?at=%d" % (self.path, sent), data)[0] != 200:
                return
            sent += len(data)

    def leave(self, *_):
        """ssh stops this program with a signal when it's done: tell the server, so the Mac's side ends too."""
        try:
            link = connection(self.url, 5)
            link.request("DELETE", self.url.path + self.path)
            link.getresponse().read()
        except (OSError, http.client.HTTPException):
            pass
        os._exit(0)

    def run(self):
        quiet()
        for number in (signal.SIGHUP, signal.SIGTERM):
            signal.signal(number, self.leave)
        threading.Thread(target=self.upload, daemon=True).start()
        received = 0
        while True:
            status, data = self.request("GET", "%s?from=%d" % (self.path, received))
            if status == 200:
                write_all(data)
                received += len(data)
            elif status != 204:
                if not received:
                    raise Refused(data.decode("utf-8", "replace").strip()[:500])
                return 0 if status == 410 else 1


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    url = urllib.parse.urlsplit(sys.argv[1])
    wanted = os.environ.get("MAC_SSH_TRANSPORT")
    try:
        if wanted == "requests":
            link = Requests(url)
        else:
            try:
                link = WebSocket(url)
            except Unsupported:
                if wanted == "websocket":
                    raise
                link = Requests(url)
        code = link.run()
    except (BrokenPipeError, KeyboardInterrupt):
        code = 0
    except (Refused, Unsupported, OSError) as error:
        explain("Mac SSH: %s" % error)
    sys.stdout = None
    os._exit(code)


main()
