#!/usr/bin/env python3
"""HTTP forward proxy for the SSH tunnel. Bind locally and dial public DNS answers only."""

import asyncio
import ipaddress
import socket
from urllib.parse import urlsplit

TIMEOUT = 45
LIMIT = 32 * 1024
SLOTS = asyncio.Semaphore(32)
BLOCKED_SUFFIXES = (".local", ".internal", ".lan", ".home.arpa", ".ts.net", ".localhost")
BLOCKED_IPV4 = tuple(ipaddress.ip_network(net) for net in (
    "100.64.0.0/10", "192.0.0.0/24", "192.88.99.0/24", "224.0.0.0/4", "240.0.0.0/4",
))
# Keep only Internet-routable IPv6 and skip transition and special-use networks.
IPV6_GLOBAL = ipaddress.ip_network("2000::/3")
BLOCKED_IPV6 = tuple(ipaddress.ip_network(net) for net in ("2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"))


def public_ip(address):
    ip = ipaddress.ip_address(address)
    if not ip.is_global or ip.is_multicast:
        return False
    if ip.version == 4:
        return all(ip not in network for network in BLOCKED_IPV4)
    return ip in IPV6_GLOBAL and all(ip not in network for network in BLOCKED_IPV6)


async def dial(host, port):
    if port not in (80, 443, 8080, 8443) or not host:
        raise PermissionError()
    host = host.rstrip(".").lower()
    if host == "localhost" or host.endswith(BLOCKED_SUFFIXES) or ("." not in host and ":" not in host):
        raise PermissionError()
    # Resolve once, check every candidate, and connect to the numeric IP that was checked.
    loop = asyncio.get_running_loop()
    addresses = await asyncio.wait_for(loop.getaddrinfo(host, port, type=socket.SOCK_STREAM), 8)
    for family, _, _, _, target in addresses:
        address = target[0]
        if not public_ip(address):
            continue
        try:
            return await asyncio.wait_for(asyncio.open_connection(address, port, family=family, flags=socket.AI_NUMERICHOST), 5)
        except (OSError, asyncio.TimeoutError):
            continue
    if not any(public_ip(target[0]) for _, _, _, _, target in addresses):
        raise PermissionError()
    raise OSError("No upstream address reachable")


async def pipe(reader, writer):
    while data := await asyncio.wait_for(reader.read(65536), TIMEOUT):
        writer.write(data)
        await asyncio.wait_for(writer.drain(), TIMEOUT)


async def proxy(reader, writer):
    upstream = None
    started = False
    try:
        async with SLOTS:
            raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 10)
            method, target, version = raw.split(b"\r\n", 1)[0].decode("ascii").split(" ")
            if version not in ("HTTP/1.0", "HTTP/1.1"):
                raise ValueError()
            connect = method == "CONNECT"
            if connect:
                url = urlsplit("//" + target)
                if url.path or url.query or url.fragment or not url.port:
                    raise ValueError()
            else:
                url = urlsplit(target)
                if method not in ("GET", "HEAD") or url.scheme != "http" or url.fragment:
                    raise ValueError()
            if url.username is not None or url.password is not None:
                raise ValueError()
            remote, upstream = await dial(url.hostname, url.port or 80)
            if connect:
                writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                await writer.drain()
                started = True
                tasks = [asyncio.create_task(pipe(reader, upstream)), asyncio.create_task(pipe(remote, writer))]
                try:
                    await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
            else:
                path = url.path or "/"
                if url.query:
                    path += "?" + url.query
                header = f"{method} {path} HTTP/1.1\r\nHost: {url.netloc}\r\nConnection: close\r\n".encode("ascii")
                allowed = {b"accept", b"accept-encoding", b"accept-language", b"range", b"user-agent", b"referer", b"origin", b"cookie", b"authorization", b"if-modified-since", b"if-none-match"}
                header += b"".join(line + b"\r\n" for line in raw.split(b"\r\n")[1:] if line.partition(b":")[0].lower() in allowed)
                upstream.write(header + b"\r\n")
                await upstream.drain()
                started = True
                await pipe(remote, writer)
    except (OSError, ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError) as error:
        if not started:
            status = b"403 Forbidden" if isinstance(error, PermissionError) else b"502 Bad Gateway"
            writer.write(b"HTTP/1.1 " + status + b"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    finally:
        if upstream:
            upstream.close()
        writer.close()


async def main():
    server = await asyncio.start_server(proxy, "127.0.0.1", 14871, limit=LIMIT)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
