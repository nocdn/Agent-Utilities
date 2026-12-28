---
name: mac-ssh
description: "Run commands on the user's Mac from your own computer with a temporary SSH session from Agent Utilities: shell commands, scripts, git, builds and copying files."
---

# Working on the user's Mac over SSH

`open_ssh_session` gives you a temporary, ordinary `ssh` connection to the user's Mac. Use it when the task needs the Mac itself: its files, its apps' command-line tools, a project checked out there, a build that has to run on macOS. For Notes, Messages, Chrome and the iPhone, the dedicated tools are better.

## Choosing a Mac & how the connection works

- Two Macs are registered: **MacBook Air** (the user's always-on home Mac, which also runs Chrome) and **MacBook Pro** (the user's main laptop). **Default to `device: "MacBook Air"` whenever the user refers to "my Mac", "my MacBook", or doesn't specify which Mac**; use `device: "MacBook Pro"` only when they specifically ask for the MacBook Pro / Pro. Call `list_devices` to confirm which Mac is online and has `features.ssh.enabled`.
- The user's Macs sit behind home NAT with macOS Remote Login off, so there is no exposed port 22. Instead, Agent Utilities on the Mac dials out to the user's self-hosted server and starts a temporary per-session `sshd -i` inside a macOS sandbox (`ssh-guard`). Every client connects to that server over WebSocket via `connect.py` (the same reverse-tunnel model as Cloudflare Tunnel or Tailscale SSH). Pass `MAC_SSH_TRANSPORT=websocket` if you want standard WebSocket only with no HTTP-request polling fallback.

## Setting up

1. Call `open_ssh_session` with `minutes` about as long as the task needs (default 60, at most 480) and `device` if targeting a specific Mac.
2. In your own computer's shell, run the `setup` command it returns, once (read it first if you like). It needs `ssh`, `ssh-keygen`, `curl` and `python3`. It makes a key pair under `~/.mac-ssh/`, sends only the public half, probes whether Unix domain sockets work for `ControlMaster`, and checks the connection.
3. Run commands with the `run` command: `ssh -F ~/.mac-ssh/<id>/config mac '<command>'`. Where Unix domain sockets are available, calls share one connection.

## Working

- Commands run as the user, in their home folder, with the PATH of their own terminal. Exit codes, stdin, stdout and stderr work as usual.
- Longer scripts: `ssh -F … mac 'zsh -s' < script.sh`. Files: `scp -F … mac:'~/path' .` and back, or `sftp -F … mac`.
- A web server or other port on the Mac: `ssh -F … -N -L 8080:127.0.0.1:3000 mac`.
- Something long-running: `nohup … > ~/Library/Logs/job.log 2>&1 &`, then check the log. Everything started in the session stops when it ends, so extend it in time with `open_ssh_session` and `session_id`.
- `sudo` isn't available, so neither are system changes. `brew install`, `swift build` and `xcodebuild` work as usual. Other tools that start a macOS sandbox of their own can't inside the session: start Chrome and Electron apps with `--no-sandbox`. `brew services start` is blocked, because services keep running after the session.
- When you're done, call `close_ssh_session`.

## When something is blocked

The Mac refuses dangerous commands, whether typed, piped or inside a script: deleting or moving the home folder, its main folders, system folders or disks, firewall and security settings, administrator commands, and setting things up to run later. A refusal looks like `Blocked by Agent Utilities: <reason>` (exit code 126), or `Operation not permitted` on a protected file or folder.

Don't look for a way around it: not a different command, another language, a copy of the program, or another route. Tell the user what you wanted to do and why, and let them decide. Most such tasks are better done by them.

## Be careful

This is the user's real computer with their real files, not a disposable sandbox. Delete only what they asked you to, check paths before `rm -rf`, keep changes to what the task needs, and don't read private files the task doesn't call for.

## When it fails

- `Mac SSH: The Mac is offline or asleep`: ask the user to wake it and check that Agent Utilities is running.
- `Mac SSH: This SSH session has ended`: open a new one and run its setup.
- `feature_disabled` from `open_ssh_session`: the user has to turn on **Allow SSH sessions** in Agent Utilities' settings on the Mac.
