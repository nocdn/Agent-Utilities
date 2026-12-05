# Agent Utilities

Agent Utilities gives AI agents controlled access to your own devices through an MCP server you host yourself. The first utility is **live location**: an agent calls `get_current_location`, your iPhone takes a fresh GPS fix and the answer comes back to the agent, usually in under a second.

```
┌────────────┐  MCP (HTTP)   ┌──────────────────────┐  WebSocket / APNs push  ┌──────────────────┐
│  AI agent  │ ────────────▶ │  backend (Bun, /mcp)  │ ──────────────────────▶ │  iPhone app       │
│ (Claude…)  │ ◀──────────── │  Docker container     │ ◀────────────────────── │  Agent Utilities  │
└────────────┘   location    └──────────────────────┘   location (WS or HTTP)  └──────────────────┘
```

- **`backend/`**: a small, dependency-free Bun server. It exposes an MCP endpoint (Streamable HTTP, stateless) and a device channel the app connects to.
- **`ios/`**: the SwiftUI iPhone app. The UI follows the same layout as the yt-dlp app: icon, title, short description, three feature bullets and a Settings button.

## How a location request reaches the phone

`get_current_location` escalates until the phone answers:

1. **WebSocket**: while the app is open (or for the few seconds after it was woken), the request goes straight down the socket.
2. **Silent push** (APNs `content-available`): this is the normal path when the app is in the background. If the socket is down, or the phone hasn't acknowledged within 4 s, the server sends a background push. iOS wakes or relaunches the app, it takes one high-accuracy fix and answers over HTTP. On an iPhone 14 Pro this answered in about 0.5 s from both a suspended and a terminated app.

The app deliberately does **not** keep any always-on location service. A continuous session, or even significant-change monitoring, keeps the location arrow showing permanently. Location is only used for the second or so it takes to answer a request (with Always access and the background indicator off). The optional *Update location in the background* setting turns on significant-change monitoring to keep `get_last_known_location` fresh; it is off by default because iOS shows the arrow while it's on.
3. **Visible notification**: if there is still no answer 7 s later (for example the app was force-quit from the app switcher, which blocks silent pushes), the server sends an alert: *"An agent wants your current location. Tap to share it."* Tapping it opens the app and answers every pending request.

If the app can't get a fix in the background itself (for example with only *While Using* access), it posts its own notification asking you to open it, and tells the server it is `awaiting_user`. Whenever you're asked to tap a notification, the agent's call keeps waiting for at least another 30 s (`USER_RESPONSE_SECONDS`), even past its normal timeout. If location permission hasn't been granted yet, tapping opens the app, shows the iOS prompt and answers as soon as you allow it. If the agent's call has already timed out by the time you tap, the fresh location is stored and `get_last_known_location` returns it.

Requests are refused when *Share location with agents* is off or iOS location access is denied. The agent gets a clear error code (`sharing_disabled`, `denied`) instead of a hang.

## MCP tools

| Tool | What it does |
|------|--------------|
| `get_current_location` | Fresh fix from the phone: latitude, longitude, accuracy, altitude, speed, address, city, country, and Apple Maps and Google Maps links. Options: `device`, `max_age_seconds` (accept a recent stored fix), `timeout_seconds` (5–120, default 30). Falls back to the last known location, with its age, if the phone can't be reached. |
| `get_last_known_location` | The most recent stored fix without contacting the phone. Kept fresh by background updates while the background session runs. |
| `list_devices` | Registered devices: connection state, push availability, location permission and accuracy, battery level. |

## Running the backend

### Docker (recommended for hosting)

```sh
cp .env.example .env          # optional: set AUTH_TOKEN, APNs settings
mkdir -p secrets && cp AuthKey_XXXXXXXXXX.p8 secrets/apns.p8   # optional, enables push wake-ups
docker compose up -d --build
docker compose logs agent-utilities   # prints the auth token if one was generated
```

The image is `oven/bun:alpine` plus the source files. It has no npm dependencies, runs as a non-root user and stores state in the `/data` volume.

### Locally with Bun

```sh
cd backend
bun install    # dev tooling only (types); the server itself has no dependencies
bun run dev    # watches for changes; listens on :8787
```

### Configuration

| Variable | Default | Purpose |
|----------|---------|---------|
| `AUTH_TOKEN` | generated into `DATA_DIR/auth-token` | Shared secret for MCP clients and the app. Sent as `Authorization: Bearer <token>` or `?token=<token>`. |
| `PORT` | `8787` | HTTP port. |
| `DATA_DIR` | `./data` (`/data` in Docker) | Device registry, last known locations and the generated token. |
| `APNS_KEY_ID` / `APNS_TEAM_ID` | none | Enable push wake-ups (APNs token auth). |
| `APNS_KEY_PATH` or `APNS_KEY` | none | The `.p8` key file, or its PEM contents (with `\n` escapes allowed). |
| `APNS_TOPIC` | `bartoszbak.org.agent-utilities` | The app's bundle id. |
| `APNS_ENV` | `sandbox` | Fallback only; the app reports its own environment (Xcode builds use `sandbox`, TestFlight/App Store builds use `production`). |
| `REQUEST_TIMEOUT_SECONDS` | `30` | Default wait for `get_current_location`. |
| `USER_RESPONSE_SECONDS` | `30` | Minimum time to keep waiting once the owner is asked to tap a notification (10–110). |

Put the server behind HTTPS (for example a reverse proxy or Tailscale) when hosting it publicly. The app accepts plain `http://` too, so a LAN address works for development.

## Connecting an agent

Claude Code:

```sh
claude mcp add --transport http agent-utilities https://your-host/mcp \
  --header "Authorization: Bearer $AUTH_TOKEN"
```

For any other MCP client, use the Streamable HTTP URL `https://your-host/mcp` with the bearer header. If a client only accepts a URL, use `https://your-host/mcp?token=$AUTH_TOKEN`, or `https://your-host/mcp/$AUTH_TOKEN` for clients that reject query strings (such as Executor).

Quick check with curl:

```sh
curl -s https://your-host/mcp -H "Authorization: Bearer $AUTH_TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_current_location","arguments":{}}}'
```

## The iPhone app

```sh
cd ios
xcodegen generate            # project.yml is the source of truth; the generated project is committed too
open AgentUtilities.xcodeproj
```

The app targets iOS 26+ and uses automatic signing with team `7CAU3XFRLQ`. Its capabilities are Push Notifications, Time Sensitive Notifications, and the Location updates and Remote notifications background modes.

In the app, open **Settings** and:

1. Turn on **Share location with agents**, then allow location access. Choose **Always** and keep **Precise Location** on.
2. Enter the **server URL** and **access token**. The Status section shows *Connected* once the socket is up.
3. Optionally turn on **Update location in the background** so `get_last_known_location` stays fresh between requests. It uses significant-change monitoring, so iOS shows the location arrow while it's on. Live requests work either way through push wake-ups.

You can also configure the app from a link: `agent-utilities://configure?server=https://your-host&token=…`. For development, launch arguments work too: `xcrun devicectl device process launch --device <udid> bartoszbak.org.agent-utilities -- -AUServerURL http://<mac-ip>:8787 -AUAuthToken <token>`.

**Diagnostics:** the app logs connections, wake-ups and requests to `Library/Logs/agent-utilities.log`. Export it from Settings → Diagnostics, or pull it from a connected device:

```sh
xcrun devicectl device copy from --device <udid> --domain-type appDataContainer \
  --domain-identifier bartoszbak.org.agent-utilities \
  --source Library/Logs/agent-utilities.log --destination ./agent-utilities.log
```

## Device protocol

The app speaks JSON messages over `GET /device/ws` (WebSocket). When it has no socket, for example during a push wake, it sends the same messages to `POST /api/device/messages`.

- App → server: `hello` (device info, permissions, battery, push token), `location` (optionally with `requestId`), `location_error`, `request_state` (`locating` / `awaiting_user`).
- Server → app: `welcome` (with any pending requests), `location_request`.
- `GET /api/device/pending?deviceId=…` lists requests that are still waiting, so a freshly opened or woken app can answer them.

## Limits

- iOS doesn't deliver silent pushes to an app the user force-quit; the visible notification covers that case.
- Low Power Mode and iOS push budgets can delay silent pushes.
- Silent pushes are rate-limited by iOS (Apple's guidance is a few per hour). Under heavier use some requests fall back to the tap-to-share notification. The proper fix is Apple's Location Push Service Extension (what Life360 uses), which needs the `com.apple.developer.location.push` entitlement granted by Apple.
- If a silent push is held back, the visible notification follows 7 s later and answers as soon as you tap it.
- A request uses best accuracy for at most about 12 s, then location updates stop again.
