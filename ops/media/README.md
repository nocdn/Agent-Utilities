# Residential proxy for the media worker

Agent Utilities includes its own downloader. The Compose worker downloads and converts media on the VPS and shares the media volume with the backend. It has no Docker network. Its only outbound path is a local TCP relay to the Air or iPhone Unix socket. The media volume holds the queue, download artifacts and their expiry metadata.

## VPS

Install the Compose overlay from the repository alongside the main Compose file:

```sh
docker compose -f docker-compose.yml -f compose.media.yml up -d --build
```

To make plain Docker Compose commands use both files on this host, set `COMPOSE_FILE=docker-compose.yml:compose.media.yml` in the deployment’s `.env`.

The build checks the latest stable yt-dlp release and includes FFmpeg and Deno. Rebuild with the same command to pick up extractor updates. For HTTPS links, put the existing backend behind an HTTPS reverse proxy that forwards the Host and scheme and allows WebSockets.

For the Air route, reserve a dedicated SSH account and give it only the Air's public key in authorized_keys, prefixed with `restrict,port-forwarding`. The account needs no shell access. Put the following options in an sshd include and reload sshd after validating the configuration with `sshd -t`.

```text
Match User au-media
    AuthenticationMethods publickey
    PasswordAuthentication no
    AllowTcpForwarding remote
    PermitListen 127.0.0.1:14871
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    PermitTTY no
    X11Forwarding no
    MaxSessions 0
Match all
```

Create `/var/lib/agent-utilities/media-proxy`, accessible to the worker's UID/GID 1000. Install the included systemd socket and service in `/etc/systemd/system`, reload systemd, and enable and start `agent-utilities-media-proxy.socket`. The socket connects to the loopback TCP port reserved for the SSH reverse tunnel. Set `MEDIA_PROXY_DIR` if you change the socket directory and update the unit accordingly.

## MacBook Air

Run `/usr/bin/python3 air-proxy.py` as a launch agent for the logged-in user. Run the following command under a second launch agent with `KeepAlive` and a pinned known_hosts entry. Substitute the actual Air key, known_hosts file and VPS host.

```sh
ssh -NT -i ~/path/to/air-key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile=~/path/to/known_hosts -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
  -R 127.0.0.1:14871:127.0.0.1:14871 au-media@vps.example
```

The Air proxy binds to localhost, resolves destinations itself, and connects only to public addresses. It supports HTTP GET/HEAD and HTTPS CONNECT on web ports. The SSH key lives on the Air.

## iPhone

When both routes are down, the server sends a **Proxy download waiting** notification to the paired iPhone. Tap it to let that job use the phone's connection. The iPhone can also volunteer for queued jobs while Agent Utilities is open through **Settings → Allow this iPhone as a download proxy**. Keep the app in the foreground until the transfer completes. The fallback can use cellular data.

## Agent workflow

Call `download_media` with a source URL, track mode and output format. Use `get_media_download` with the returned job ID until the file is ready. The worker handles one job at a time and keeps completed files for up to 24 hours, subject to its 8 GiB storage budget. Files and inputs are limited to 2 GiB each. Anyone holding an unexpired file link can download it. A queued job waits for a residential route for up to two hours.
