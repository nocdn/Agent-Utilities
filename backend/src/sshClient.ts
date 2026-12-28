import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SshSession } from "./ssh";

/** The ProxyCommand that carries ssh over HTTPS (see the file itself). */
export const connectScript = readFileSync(join(import.meta.dir, "connect.py"), "utf8");

/** Where a session's files live on the agent's computer. */
export function sessionFolder(session: SshSession): string {
  return `~/.mac-ssh/${session.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 8)}`;
}

const single = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Sets up `ssh mac` for one session: makes a key pair on the agent's computer, sends the public half to the server and
 * writes an ssh config that pins the Mac's host key. Running it again on the same computer is harmless.
 */
export function setupScript({ base, session, name }: { base: string; session: SshSession; name: string }): string {
  const folder = sessionFolder(session).replace("~", "$HOME");
  return `#!/bin/sh
# Sets up a temporary SSH connection to ${name.replace(/[^\x20-\x7e]/g, "?")}, opened with Agent Utilities' open_ssh_session.
# The Mac sits behind home NAT with Remote Login off and dials out to this self-hosted server, so every client connects
# through the server via connect.py (standard WebSocket by default; set MAC_SSH_TRANSPORT=websocket to disallow fallback).
# It makes a key pair here, sends only the public half to the server, and writes an ssh config in ~/.mac-ssh.
# Your own ~/.ssh is not touched, and the private key never leaves this computer.
set -eu
umask 077
dir="${folder}"
for tool in ssh ssh-keygen curl python3; do
  command -v "$tool" >/dev/null || { echo "Mac SSH needs $tool on this computer (Debian/Ubuntu: apt-get install openssh-client curl python3)." >&2; exit 1; }
done
mkdir -p "$dir"
[ -f "$dir/key" ] || ssh-keygen -q -t ed25519 -N '' -C agent -f "$dir/key"
curl -fsS ${single(`${base}/connect.py`)} -o "$dir/connect.py"
status=$(curl -sS -o "$dir/known_hosts" -w '%{http_code}' --data-binary @"$dir/key.pub" ${single(`${base}/key`)})
[ "$status" = 200 ] || { echo "Mac SSH: $(cat "$dir/known_hosts")" >&2; rm -f "$dir/known_hosts"; exit 1; }
cat > "$dir/config" <<EOF
Host mac
  HostName mac
  HostKeyAlias agent-utilities-mac
  User ${session.user}
  ProxyCommand python3 "$dir/connect.py" ${base}
  IdentityFile "$dir/key"
  IdentitiesOnly yes
  IdentityAgent none
  UserKnownHostsFile "$dir/known_hosts"
  StrictHostKeyChecking yes
  BatchMode yes
  ForwardAgent no
  ServerAliveInterval 15
  ServerAliveCountMax 4
  ConnectTimeout 30
  LogLevel ERROR
EOF
# Share one connection across commands when this environment allows Unix domain sockets.
shared="$dir/shared"
[ "\${#shared}" -le 80 ] || shared="$(mktemp -d /tmp/mac-ssh.XXXXXX)/shared"
if python3 -c 'import os, socket, sys; p = sys.argv[1]; s = socket.socket(socket.AF_UNIX); s.bind(p); s.close(); os.unlink(p)' "$shared.probe" 2>/dev/null; then
  cat >> "$dir/config" <<EOF
  ControlMaster auto
  ControlPath "$shared"
  ControlPersist 10m
EOF
fi
rm -f "$shared.probe"
user=$(ssh -F "$dir/config" mac 'id -un')
printf 'Connected to %s as %s. Run commands with: ssh -F %s mac %s\\n' ${single(name.replace(/[\x00-\x1f\x7f]/g, " "))} "$user" ${single(`${sessionFolder(session)}/config`)} "'<command>'"
`;
}
