# Agent Utilities

Agent Utilities gives AI agents controlled access to your own devices through an MCP server you host yourself. From your iPhone, agents can get your **live location** (a fresh GPS fix, usually in under a second) and your **location history** (where you've been, as a timeline of places and journeys), read and manage **Apple Reminders**, **send you notifications**, look up **contacts**, read your **Health and Fitness data** (workouts, heart rate, sleep and about 200 more types), and read **steps, motion activity and device status**.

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

The app deliberately does **not** keep any always-on location service. A continuous session, or even significant-change monitoring, keeps the location arrow showing permanently. Location is only used for the second or so it takes to answer a request (with Always access and the background indicator off). The optional *Update location in the background* setting turns on significant-change monitoring to keep `get_last_known_location` fresh, and *Location history* adds visit monitoring on top (see [Location history](#location-history)); both are off by default because iOS shows the arrow while they're on. Neither raises the Dynamic Island's background-location pill.
3. **Visible notification**: if there is still no answer 7 s later (for example the app was force-quit from the app switcher, which blocks silent pushes), the server sends an alert: *"An agent wants your current location. Tap to share it."* Tapping it opens the app and answers every pending request.

If the app can't get a fix in the background itself (for example with only *While Using* access), it posts its own notification asking you to open it, and tells the server it is `awaiting_user`. Whenever you're asked to tap a notification, the agent's call keeps waiting for at least another 30 s (`USER_RESPONSE_SECONDS`), even past its normal timeout. If location permission hasn't been granted yet, tapping opens the app, shows the iOS prompt and answers as soon as you allow it. If the agent's call has already timed out by the time you tap, the fresh location is stored and `get_last_known_location` returns it.

**Settings → Notifications** on the phone decides what you hear about: *Location access* (a receipt each time an agent reads your location, last known location, places or history; off by default), *Location requests* (the tap-to-share alerts above; on by default, and with it off those requests fail instead), *Battery checks* (a receipt each time an agent reads the battery; off by default; the server's own checks for a [battery trigger](#battery-triggers) don't count), *Health access* (a receipt each time an agent reads Health data; off by default), *Health requests* (an alert when an agent wants Health data while the iPhone is locked; on by default) and *Reminder changes*.

Requests are refused when *Share location with agents* is off or iOS location access is denied. The agent gets a clear error code (`sharing_disabled`, `denied`) instead of a hang.

## MCP tools

| Tool | What it does |
|------|--------------|
| `get_current_location` | Fresh fix from the phone: latitude, longitude, accuracy, altitude, speed, address, city, country, and Apple Maps and Google Maps links. Options: `device`, `max_age_seconds` (accept a recent stored fix), `timeout_seconds` (5–120, default 30). Falls back to the last known location, with its age, if the phone can't be reached. |
| `get_last_known_location` | The most recent stored fix without contacting the phone. Kept fresh by significant-change updates while *Update location in the background* is on. |
| `get_location_history` | Where the user has been, read from the server (never wakes the phone): a timeline of **stays** (place name and address when known, arrival, departure, duration, whether it's ongoing) and **moves** between them (distance, duration, average speed, likely mode), the **top places** by time spent, the last known location and the recording status. Ranges: `range` (`last_hour`, `last_3_hours`, `last_6_hours`, `last_12_hours`, `last_24_hours` (default), `today`, `yesterday`, `last_7_days`, `last_30_days`; days follow the phone's time zone), or `hours`/`days` back from now, or `start`/`end` (ISO 8601, local time without an offset, or a bare date). `include_points` adds the raw points (thinned to `max_points`, default 300). Times come back in the phone's time zone with their offset. |
| `list_places` | The places the owner saved in the app (Home, Work…): whether they're there now (from the phone's geofences, without waking it), since when, when they last arrived and left, and the active place triggers. |
| `find_location` | Looks a place up in Apple Maps on the phone ("Chelmsford train station"), searching around the owner. Returns the matches (best first) with name, address, kind of place, distance from the owner, a map link and a `location_id` for `create_place_trigger`. Its guidance tells the agent to ask the owner to choose whenever more than one match could fit or the request is vague. |
| `create_place_trigger` | Wakes an agent when the owner arrives at (`on: arrive`) or leaves (`on: leave`) a place, e.g. "when I get home, remind me to take out the trash". Takes a saved `place` or a `location` id from `find_location` (with an optional `radius_meters`, default 200), `on`, an optional `note` (sent back in the event), `repeat` (default: once) and `expires_in_days`. Returns the trigger id, the event to subscribe to and, for a found location, whether the phone confirmed its geofence (see [Place triggers](#place-triggers)). |
| `cancel_place_trigger` / `test_place_trigger` | Stops a trigger, or sends a test event for it right away (marked `test: true`; the trigger stays armed) so an agent can check its subscription. |
| `list_devices` | Registered devices: connection state, push availability, time zone, location permission and accuracy, and each feature's on/off state and permission (on a Mac: Full Disk Access, Notes automation, Contacts, open at login, setup and each switch). |
| `send_notification` | Shows a notification on the phone: `title`, `body` (about four lines in the banner), optional `subtitle`, `interruption_level` (`passive`, `active`, `time_sensitive`), `sound`, `url` (shown as a link) and `thread`. Pass `options` (2–10 choices, the iOS expanded notification limit; each `{label, id?, destructive?, require_unlock?}`) to show native buttons in the notification's long-press menu (and in the app sheet if tapped). Waits up to `wait_seconds` (0–20, default 15) for a quick reply, or returns `status: "pending"` with a `prompt_id` so the agent can subscribe to `notification.responded` or poll `get_notification_response`. By default, actions require Face ID / Touch ID / passcode on a locked screen (`require_unlock`, always true for `destructive` options). |
| `get_notification_response` | Checks or waits (`wait_seconds`, 0–20, default 15) for the user's answer to an interactive notification by `prompt_id`, returning `answered` (with the chosen option), `dismissed`, `expired`, or `pending`. |
| `list_reminder_lists` | Reminder lists with colour, account, number of open reminders and which one is the default. |
| `list_reminders` | Reminders filtered by `list`, `status` (`incomplete`, `completed`, `all`), `due_before`/`due_after`, text `query` and `limit`; soonest due first. |
| `get_reminder` | One reminder with every field. |
| `create_reminder` | Title plus optional `notes`, `list`, `due` (`YYYY-MM-DD` all-day or ISO date-time), `notify`, `priority`, `url`, `alarms` (absolute or minutes before), `location_alarm` (arriving at or leaving a place: a saved place's name or coordinates) and `recurrence` (daily/weekly/monthly/yearly, interval, weekdays, end date or count). |
| `create_reminders` | Up to 100 reminders in one call, validated first and saved together. |
| `update_reminder` | Changes any of the fields above, renames, moves between lists, completes or reopens. Alerts follow a changed due time. |
| `complete_reminder` / `delete_reminder` | Ticks off or deletes a reminder. |
| `create_reminder_list` / `update_reminder_list` / `delete_reminder_list` | Manage lists (name, colour). Deleting needs the exact name or id. |
| `search_contacts` | Searches by name, phone number or email (with a looser fallback match) and returns phones, emails, addresses, company, job title, birthday, dates and relations. |
| `get_motion_activity` | Current activity and a timeline of stationary/walking/running/cycling/driving segments for the last `hours` (up to 168), with minutes per activity. |
| `get_steps` | Steps, distance, floors and pace between `start` and `end` (default: today). |
| `get_battery_level` | How charged the iPhone is (`battery_percent`, in iOS's 5% steps), `state` (`charging`, `full`, `unplugged`), `plugged_in` and Low Power Mode. Asks the phone live, even when the app is closed; a reading under `max_age_seconds` (default 30) old is reused. If the phone can't be reached within 15 s, `last_known` has its last reported level and age. `triggers` lists the active battery triggers. |
| `create_battery_trigger` | Wakes an agent when the battery drops to `percent` (5–95), e.g. "when my battery gets to 15%, text my brother". Takes an optional `note` (sent back in the event), `repeat` (default: once) and `expires_in_days`. Returns the trigger id, the event to subscribe to and the level now, or `already_reached` if the battery is already that low (see [Battery triggers](#battery-triggers)). |
| `cancel_battery_trigger` / `test_battery_trigger` | Stops a battery trigger, or sends a test event for it right away. |
| `get_health_summary` | Health and fitness day by day (up to 31 days): activity rings, steps, energy, heart rate, HRV, sleep, workouts, weight and more, plus the latest value of things measured now and then (see [Health and Fitness](#health-and-fitness)). |
| `get_workouts` / `get_workout` | Workouts with totals per activity, and one in full: every statistic recorded with it, splits, heart rate zones, laps, pauses, any series over time (heart rate, power, cadence…), heart rate recovery and, with `route: true`, the GPS route. |
| `get_sleep` | Night by night: hours asleep, stages, awakenings, efficiency, naps, overnight heart rate, HRV, breathing, blood oxygen and wrist temperature, and averages. |
| `query_health_data` | Any of about 200 Health data types over any period, as single readings or grouped from per minute to per year (`bucket`), optionally from one `source`. |
| `list_health_data` | Which types have data, with units, first and latest dates and the latest value. |
| `get_health_profile` | Age, sex, height, weight, blood type, resting heart rate, VO2 max, activity goals, heart rate zones and medications. |
| `install_app` | Installs an iPhone app an agent built when the phone isn't with the Mac, on any network. Takes optional `notes` (what changed) and returns a `send_command` to run with the path of the signed `.app`, `.ipa` or `.xcarchive`. See [Installing apps over the air](#installing-apps-over-the-air). |
| `get_app_install` | How far an install got: `awaiting_upload`, `waiting_for_user`, `opened`, `installing` or `interrupted` (`wait_seconds` 0–20 waits for a change). Without an `install_id`, the builds the phone can still install. |
| `open_ssh_session` | A temporary SSH connection to the Mac (`minutes`, 5–480, default 60; pass `session_id` to extend one), so an agent runs commands from its own cloud computer with a normal `ssh`. Returns a one-line `setup` command and the `ssh` command to use. Dangerous commands are blocked on the Mac (see [SSH sessions](#ssh-sessions)). |
| `close_ssh_session` | Ends a session: its connections close, what it started stops and its key stops working. |
| `get_device_status` | Battery, Low Power Mode, thermal state, network, storage, local time and time zone, and every feature's permission. |

### How phone commands run

Reminders, contacts, motion and status tools are *commands*. They travel like location requests (WebSocket, then a silent push, then a visible push) and run in the app. As soon as the phone starts on one it reports `running`, which stops the escalation. If the visible push is needed (the app was force-quit or iOS held back the silent push), the **notification service extension** runs the command itself and turns the notification into a receipt, for example *Reminder added · “Buy milk” · today 17:30*. The app and the extension claim each request with a file in the shared app group container, so a change never runs twice. A read is safe to repeat, so the extension answers it itself if iOS suspended the app halfway. Duplicate reminders can't happen even when both receive it.

When a command needs an iOS permission that hasn't been granted yet, it can't ask from the background. The owner gets *“An agent wants to add the reminder “Buy milk”. Tap to allow Reminders access.”*, the call waits (`awaiting_user`), and tapping opens the app, shows the iOS prompt and finishes the command. Errors come back to the agent as `permission_needed`, `denied`, `feature_disabled`, `not_found`, `invalid` or `failed`, each with a readable message.

None of these features use location services, so none of them can turn on the location indicator. Location-based reminder alerts are monitored by iOS's Reminders service, not by this app.

## Installing apps over the air

`install_app` gets an app an agent built onto the iPhone when `xcrun devicectl` can't reach it. iOS turns off its developer install service away from Wi-Fi, so this uses iOS's over-the-air installs (`itms-services`), which only need the internet:

1. The agent calls `install_app` and runs the `send_command`. The script checks the app's signature, zips it and uploads it to `/builds/<id>`.
2. The server reads the build (`backend/src/ipa.ts`) and refuses one iOS wouldn't install, saying why: a simulator, unsigned or App Store build, an expired profile, a profile (the app's or an extension's) without the iPhone in it (`IPHONE_UDIDS`), or a newer minimum iOS than the phone has. The same command can be run again after a fix.
3. The phone shows *"Rise is ready to install"* with the notes. Tapping it opens the app, which opens iOS's install prompt and nothing else of its own; the owner taps **Install**. If the app is already open, the prompt comes up by itself. A newer build of the same app replaces the older notification.

iOS always asks: only a supervised iPhone installs without a tap. The build has to be signed for the iPhone (development or ad hoc), and development builds need Developer Mode on.

The server follows an install by what iOS asks it for: the manifest (`opened`: the prompt is up), then the app itself (`installing`: the owner tapped Install). It can't see whether iOS finished, except for Agent Utilities itself, which reports its version. When Agent Utilities updates itself it goes to the Home Screen after the prompt, since iOS doesn't replace an app that's on screen.

The newest 5 builds of each app are kept (10 GB in all), until their provisioning profile expires. **Settings → App Builds** lists them, to install one that was missed or an earlier one: tap it for iOS's install prompt, or swipe to delete. A build's id is 128 random bits and the only credential for its files, as iOS's installer can't send a token; `/builds/<id>` is also a page with an Install button, which phones with an older Agent Utilities get as a link.

## Location history

With **Update location in the background** and **Location history** on, the iPhone records where you go and the server keeps it for `get_location_history`.

**Collecting it (on the phone).** Only iOS's low-power location services are used, the same approach as Life360-style apps with Always access:

- **Significant-change monitoring** delivers a fix about every 500 m of movement, at most every few minutes, and nothing while you stay put. It is mostly cell-tower and Wi-Fi based and relaunches the app in the background, even after iOS terminated it.
- **A moving geofence** (region monitoring) is kept around the last point, sized to about a minute of travel at the current speed (150 m on foot, up to 1 km on a motorway). Leaving it wakes the app for the next point and the geofence moves there. That gives a point every few hundred metres instead of every 500 m or more, and still nothing while you stay put.
- **Visit monitoring** reports arriving at a place and leaving it, with times and a coordinate averaged over the stay. Each place is named once with Apple Maps reverse geocoding (for example *Tesco Express* or a street address).

While the app is awake for one of these, it takes one short precise fix (±10 m, at most 8 s of GPS, at most once every 2 minutes) if the fix it was given is worse than ±25 m. It skips that in Low Power Mode.

**Rough fixes.** Without GPS or Wi-Fi (the Tube, mostly) iOS can only guess from cell towers, often kilometres off. A fix worse than ±200 m gets up to 15 s of GPS instead of 8. If it's still rough, it is stored, the moving geofence stays around the last good point, and the app tries again on its next wake-up. A suspended app can't wake itself, so the server also sends one silent push (`kind: refix`) 75 s later, unless a good fix arrives first, at most twice an hour. The better point has the source `retry`.

There is no continuous GPS, no `CLBackgroundActivitySession` and `showsBackgroundLocationIndicator` stays off, so the Dynamic Island never shows the blue background-location pill. iOS's small status-bar arrow does show while monitoring is on, as for any app with Always access that uses these services.

**Syncing it.** Each fix or visit is sent while the app is awake for it anyway (one small HTTPS request, no extra wake-ups). If that fails (no signal), it waits in a queue on the phone (`history-queue.json` in Application Support, up to 5,000 items) and goes up in batches of 200 with the next delivery, wake-up or socket connection. Messages are idempotent (keyed by device and time), so a batch that's resent is ignored rather than doubled.

**Storing it (on the server).** `history.sqlite` in `DATA_DIR` (SQLite through `bun:sqlite`, so still no dependencies) holds `points` (time, coordinate, accuracy, altitude, speed, course, source: `update`, `geofence`, `retry`, `request` or `manual`, and a short address when the phone looked one up) and `visits` (arrival, departure, coordinate, accuracy, name, address, city, country). iOS reports a visit twice, on arrival and on departure, and the server joins the two. Fixes from agent requests and *Send Location Now* are recorded too. Nothing is stored while the phone reports history off, and **Delete Location History** in the app's Settings deletes everything the server holds for that phone.

**Building the timeline.** Visits become stays. An open visit (iOS hasn't reported leaving yet) ends at the next visit or the first point more than 300 m away; otherwise it's ongoing. A gap of 45 minutes or more between two points becomes an inferred stay near the first one, since significant-change updates stop while you stay put. The points between stays become moves: straight-line distance, so real routes are longer. Rough points (worse than ±200 m) never count towards a route, its distance or where a stay was. They can still show that you left a place, when they're too far away for their error to explain. `get_location_history` counts them as `rough_points` and marks them `rough`.

**Checking on it.** The server logs every stored point and visit, every query and every prune under `[history]` (accuracy, source and times only, never coordinates or place names): `docker compose logs agent-utilities | grep history`. The phone logs refinements, visits, uploads and queue sizes to its diagnostics log (lines starting `history:`), and reports in each `hello` whether significant-change and visit monitoring are registered, how many items are queued, and the last event, upload and error. `list_devices` (`location_history`) and `get_location_history` (`recording`) show that report.

## Health and Fitness

Agents can read everything in Apple Health except clinical records: every quantity (steps, heart rate, power, nutrition…), every category (sleep, symptoms, cycle tracking, mindful minutes…), workouts with their routes, activity rings, ECGs, heartbeat series, blood pressure, State of Mind, mental wellbeing questionnaires, food, medications and doses, audiograms and vision prescriptions. Access is read-only.

- **Live only.** The iPhone answers each question from its own Health store. The server passes the answer on without storing or logging it (it logs the names of the arguments, not their values).
- **Off by default.** Turn on **Settings → Agent Access → Health**. In iOS's sheet, tap **Select All**, **Continue**, then choose **All Recorded Data and Future Data** (the other choice shares only the past 30 days, and answers then say so in `shared_since`) and **Allow**. **Share Medications…** and **Share Glasses Prescriptions…** below the switch open iOS's separate pickers for those. Change what's shared later in the Health app → your picture → Apps → Agent Utilities.
- **While the iPhone is locked**, iOS encrypts Health data about 10 minutes after locking. A question that comes in then shows *Unlock to share Health data* and waits up to 45 s; if you unlock and tap in time, the agent gets its answer, otherwise it gets `awaiting_user` and nothing is sent when you unlock later. With *Health requests* off, the agent gets `locked` straight away.
- **iOS never says what wasn't shared**: a type that's switched off looks the same as one without data, so answers say "no data, or it isn't shared".
- Totals per hour, day and so on are HealthKit's own, which count a walk recorded by both watch and phone once. Sleep recorded by several apps uses the one with stages.
- Answers stay compact (tables of rows), and one longer than 300,000 characters is refused with a hint to narrow the question.

## Place triggers

Agents can be woken when the owner arrives at or leaves a saved place ("when I get home, remind me to take out the trash") or anywhere they look up in Apple Maps ("when I get to Chelmsford station, remind me to grab a coffee").

1. **Places** are saved in the app (Settings → Places: a name, the current location or an address, and a radius). The phone keeps a geofence on each (classic region monitoring, which relaunches the app; up to 14 places) and reports every crossing to the server as a `place` message, through the same queue as the history. Now and then it also reports which side of each place it's on, so the server's view recovers from a crossing iOS didn't deliver. This needs *Update location in the background* and Always access, but not *Location history*.
2. **A trigger** is armed by an agent with `create_place_trigger` (place, arrive or leave, a note, once or every time). The server keeps triggers in `triggers.sqlite` in `DATA_DIR`. Only armed triggers send anything: arriving home with nothing armed wakes nobody.
   - **Somewhere that isn't saved**: the agent runs `find_location` (Apple Maps search on the phone, in the app or its notification extension), the owner picks a match if there's any doubt, and the trigger takes its `location_id`. The server keeps the location and sends the phone the ones armed triggers wait on: in every `welcome` (the answer to a hello, over the socket or HTTP), in a `watch` message when they change, and with a silent push (`kind: watch`) when one is added while the app isn't connected. The phone also says hello when it leaves the moving geofence, so it collects a new location as soon as the owner moves even if iOS held the push back. It watches up to 5 such locations; hello reports them as `watching`, and `create_place_trigger` waits up to 10 seconds for that confirmation. Once no armed trigger needs a location, the phone stops watching it.
3. **When it happens**, the server sends a signed event (`POST EVENTS_WEBHOOK_URL`, HMAC-SHA256 of the body in `x-agent-utilities-signature: sha256=<hex>`). In the Executor app the webhook raises it as the MCP event `agent-utilities.trigger.fired`, filtered by `trigger` (the id), `place` and `kind`, and Executor delivers it to subscribed agents (ChatGPT dots and Work chats subscribe to it). The event carries the place, the local time, the agent's note and `test`.

Leaving only counts after 2 minutes outside, and an arrival within those 2 minutes is treated as GPS drift and ignored. Events that reach the server more than 12 hours late (the phone was offline) don't fire anything. Deliveries (`backend/src/outbox.ts`, logged under `[events]`) are retried for 6 hours with the same event id (Executor delivers an id once). If they still fail, or the webhook rejects them (a wrong secret, say), the owner gets a notification with the trigger's note instead, so the reminder isn't lost. The server logs all of this under `[places]`, with ids only, never place names or notes.

For a reminder that needs no agent, `create_reminder` with `location_alarm.place` is simpler: Apple Reminders shows it by itself, offline too.

## Battery triggers

Agents can also be woken when the iPhone's battery drops to a level ("when my battery gets to 15%, text my brother"): `create_battery_trigger`, then the same `trigger.fired` event, with `kind: battery`, the level (`battery_percent`), whether it's charging and the agent's note. Agent Utilities only delivers the event: it can't send texts, so the agent needs its own way to do what it promised.

iOS never wakes an app at a battery level, so the server asks the phone, only while a battery trigger is active and only as often as the battery could get there (at 1% a minute):

- **Far from the level** it waits a minute per percent to go: at 80% with a trigger at 15%, the next check is in 65 minutes. Just above the level it's every 10 minutes, or up to every 20 if the battery hasn't moved for a while, and never sooner than 30 while it's charging. That's about 30 checks on a day that goes from full to 15%, and none at all without a trigger.
- **Each check** is one quiet push that the notification extension answers in about a second. It doesn't start the app, use location or show anything, and it's dropped rather than stored if the phone is offline (the server then tries again after 10, 20, 40 and 60 minutes). Readings that arrive anyway, like the app's `hello` or an agent's own check, count too and put the next check off.
- **How exact it is**: iOS gives apps the level in 5% steps, so a 15% trigger can fire a few percent either side of what the phone itself shows, normally within 10 minutes. A phone that sits idle and is then used hard can be a few percent lower by the time it's noticed.
- **Every time**: with `repeat`, it fires again only after the battery has been at least 10% above the level, so a short top-up doesn't set it off twice.

The triggers live in `triggers.sqlite` too, and the checks are logged under `[battery]`.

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
| `DATA_DIR` | `./data` (`/data` in Docker) | Device registry, last known locations, the location history (`history.sqlite`) and the generated token. |
| `APNS_KEY_ID` / `APNS_TEAM_ID` | none | Enable push wake-ups (APNs token auth). |
| `APNS_KEY_PATH` or `APNS_KEY` | none | The `.p8` key file, or its PEM contents (with `\n` escapes allowed). |
| `APNS_TOPIC` | `bartoszbak.org.agent-utilities` | The app's bundle id. |
| `APNS_ENV` | `sandbox` | Fallback only; the app reports its own environment (Xcode builds use `sandbox`, TestFlight/App Store builds use `production`). |
| `REQUEST_TIMEOUT_SECONDS` | `30` | Default wait for `get_current_location`. |
| `USER_RESPONSE_SECONDS` | `30` | Minimum time to keep waiting once the owner is asked to tap a notification (10–110). |
| `LOCATION_HISTORY_DAYS` | `365` | How long location history is kept; `0` keeps it forever. Older points and visits are pruned every 6 hours. |
| `EVENTS_WEBHOOK_URL` / `EVENTS_WEBHOOK_SECRET` | none | Where fired triggers are sent (the Executor app's webhook Callback URL) and its Signing secret. Without them, `create_place_trigger` and `create_battery_trigger` are unavailable. |
| `IPHONE_UDIDS` | none | UDIDs (comma-separated) of the iPhone that `install_app` installs on. A build signed for none of them is refused before the owner is notified. Empty: not checked. |
| `EVENTS_NAME` | `agent-utilities.trigger.fired` | The event name agents are told to subscribe to (Executor shows it as `<app slug>.trigger.fired`). |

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

### Executor

[`executor/`](executor) is the source of the Executor app that connects agents (for example ChatGPT with the Executor plugin) to this server. It keeps the server's own title and instructions and adds two things agents see:

- a description beside the tools, telling agents to prefer their own built-in browser and switch to the `browser_*` tools when a website blocks it, since those drive a real Chrome on a home connection
- the `browser-fallback` skill ([`SKILL.md`](executor/skills/browser-fallback/SKILL.md)), which explains how
- the `mac-ssh` skill ([`SKILL.md`](executor/skills/mac-ssh/SKILL.md)): setting up and using `open_ssh_session`, and stopping to ask the user when the Mac blocks a command
- the `trigger.fired` event and the `triggerEvents` webhook that raises it (see [Place triggers](#place-triggers) and [Battery triggers](#battery-triggers)). It needs the *Agent Utilities server* account linked for everyone (paste the server's token) and the webhook set up once on the app's **Webhooks** tab: **Complete setup**, then copy the **Callback URL** and **Signing secret** into the server's `EVENTS_WEBHOOK_URL` and `EVENTS_WEBHOOK_SECRET`

The copy here has `YOUR_AUTH_TOKEN` and `your-host` in place of the token and the server's host. To change the live app, install Executor's CLI (`npm i -g executor@beta`), sign in with `executor apps login`, and find the app's id with `executor apps list`. Then:

```sh
executor apps source --app <app id> --out /tmp/agent-utilities-app   # the live source, with the real URL
# Copy in your edits, keeping the real URL in index.ts.
executor apps commit --app <app id> --files /tmp/agent-utilities-app --expected <current commit> --message "…"
executor apps deploy --app <app id> --commit <new commit>
```

## The iPhone app

```sh
cd ios
xcodegen generate            # project.yml is the source of truth; the generated project is committed too
open AgentUtilities.xcodeproj
```

The app targets iOS 26+ and uses automatic signing with team `7CAU3XFRLQ`. Its capabilities are HealthKit (in the app and the `NotificationService` extension), Push Notifications, Time Sensitive Notifications, Communication Notifications, the App Group `group.bartoszbak.org.agent-utilities` (shared with the `NotificationService` extension), and the Location updates and Remote notifications background modes. Code shared by the app and the extension lives in `ios/Shared/`.

In the app, open **Settings** and:

1. Turn on **Share location with agents**, then allow location access. Choose **Always** and keep **Precise Location** on.
2. Enter the **server URL** and **access token**. The Status section shows *Connected* once the socket is up.
3. Under **Agent Access**, allow Reminders, Contacts and Motion & Fitness (each can be switched off), and make sure notifications are allowed. **Health** is off until you turn it on (see [Health and Fitness](#health-and-fitness)).
4. Optionally turn on **Update location in the background** so `get_last_known_location` stays fresh between requests. It uses significant-change monitoring, so iOS shows the location arrow while it's on. Live requests work either way through push wake-ups.
5. With background updates on, **Location history** (on by default) also records the places you visit for `get_location_history`. **Delete Location History** removes what the server has stored.
6. Under **Places**, add the places agents can use for triggers and location reminders (Home, Work…).

You can also configure the app from a link: `agent-utilities://configure?server=https://your-host&token=…`. For development, launch arguments work too: `xcrun devicectl device process launch --device <udid> bartoszbak.org.agent-utilities -- -AUServerURL http://<mac-ip>:8787 -AUAuthToken <token>`. `-AUSet sharingEnabled=1,backgroundUpdatesEnabled=1,locationHistoryEnabled=1` sets the location switches, Debug builds take `-AUPlaces "Home=51.5007,-0.1246,150;Work=…"` to seed saved places, `-AUTestPlace "Home:leave,Work:arrive@150"` to replay geofence crossings (iOS 27 simulators can't monitor regions; `@` waits that many seconds first), `-AUTestRough` to record a ±1.4 km fix (after `xcrun simctl location <udid> clear`, so it can't be improved; the server's retry push follows 75 s later), and `-AUTestVisit` to record a visit where the device is (useful in the simulator, which never reports visits, with `xcrun simctl privacy <udid> grant location-always bartoszbak.org.agent-utilities` and `xcrun simctl location <udid> start …` to drive a route).

**Diagnostics:** the app and its extension log connections, wake-ups and requests to `Library/Logs/agent-utilities.log` in the app group container (extension lines start with `[nse]`). Export it from Settings → Diagnostics, or pull it from a connected device:

```sh
xcrun devicectl device copy from --device <udid> --domain-type appGroupDataContainer \
  --domain-identifier group.bartoszbak.org.agent-utilities \
  --source Library/Logs/agent-utilities.log --destination ./agent-utilities.log
```

### Installing without the Mac

Once the app is on the phone, update it like any other app: build it for `generic/platform=iOS` and send it with [`install_app`](#installing-apps-over-the-air).

For a phone that doesn't have the app yet, `ios/ota/publish.sh` builds it and puts it on a web page, where Safari on the iPhone installs it over the air:

```sh
zsh ios/ota/publish.sh "What changed" "Something else that changed"
```

The build is signed like the ones Xcode installs (development, so the iPhone has to be registered with the team and Developer Mode on) and installs over them, keeping the app's data and permissions. The link stays the same; each run replaces the build and its notes. Create `ios/ota/config` first (it isn't in git):

```sh
host=my-server                       # ssh host
folder=/srv/agent-utilities          # a folder it serves, writable by the ssh user
site=https://example.com/app         # that folder's address; iOS requires HTTPS
udid=00008120-…                      # the iPhone, checked against the build's profile before uploading
```

Serve `.plist` files as `text/xml` and `.ipa` files as `application/octet-stream`, both with `Cache-Control: no-cache`.

## Device protocol

The app speaks JSON messages over `GET /device/ws` (WebSocket). When it has no socket, for example during a push wake, it sends the same messages to `POST /api/device/messages`.

- App → server: `hello` (device info and time zone, `capabilities`: the commands this build can run, permissions and per-feature state including `historyEnabled`, battery, push token, and `history`: `{significantChanges, visitsMonitoring, placesMonitored, leash, pending, lastEventAt, lastUploadAt, lastError}`, `places`: `[{id, name, latitude, longitude, radius}]`), `location` (optionally with `requestId`), `visit` (`{latitude, longitude, horizontalAccuracy, arrival?, departure?, name?, address?}`), `place` (`{kind: arrive|leave|inside|outside, place: {id, name}, timestamp}`), `location_error`, `command_result` (`ok`, `result` or `error: {code, message}`), `request_state` (`locating` / `running` / `awaiting_user`, with `code: locked` when Health needs the iPhone unlocked).
- Server → app: `welcome` (with any pending requests), `location_request`, `command` (`command`, `params`).
- A Mac's `hello` can also declare `toolsets`: `[{prefix, source, version, instructions, tools: [{name, description, inputSchema, outputSchema?}]}]`. The server lists each tool as `prefix + name` with an added `device` property, adds the toolset's instructions (tool names in backticks get the prefix) to the MCP instructions, and routes calls to a device whose `capabilities` include the prefixed name. Results pass through as MCP content, images included. A hello without the field keeps the previous toolsets; an empty list removes them.
- `POST /device/files?name=…` (device token, raw body up to 1 GB) stores a file and answers `{url, path, size, mimeType, expiresAt}`; `GET /files/<id>/<name>` serves it for 24 hours to anyone with the link (images, video, PDF and plain text inline, everything else as a download, always sandboxed). At most 4 GB are kept; the oldest go first.
- Pushes carry the same request (`kind: location_request | command`, `agent_message` for `send_notification`, or `app_install` with `build_id` and `bundle_id` for `install_app`). Oversized parameters are left out (`fetch: true`) and fetched from the pending list.
- `PUT /builds/<id>` takes the build an `install_app` call reserved (within 4 hours, up to 1 GB); `GET /builds/<id>/manifest.plist`, `/app.ipa` (with ranges, so downloads resume) and `/icon.png` serve it. `GET /api/device/builds?deviceId=…` lists a phone's builds and `DELETE …&id=…` removes one.
- `GET /api/device/pending?deviceId=…` lists requests that are still waiting, so a freshly opened or woken app can answer them.
- `POST /api/device/messages` also takes an array of messages (the queued history) and answers each one; `POST /api/device/history/delete` (`{deviceId}`) deletes a device's location history.

## Limits

- iOS doesn't deliver silent pushes to an app the user force-quit; the visible notification covers that case.
- Low Power Mode and iOS push budgets can delay silent pushes.
- Silent pushes are rate-limited by iOS (Apple's guidance is a few per hour). Under heavier use some requests fall back to the tap-to-share notification. The proper fix is Apple's Location Push Service Extension (what Life360 uses), which needs the `com.apple.developer.location.push` entitlement granted by Apple.
- If a silent push is held back, the visible notification follows 7 s later and answers as soon as you tap it.
- A request uses best accuracy for at most about 12 s, then location updates stop again.

## macOS menu bar app

Build the AgentUtilitiesMac scheme in `macos/AgentUtilitiesMac.xcodeproj` (generated from `macos/project.yml` with XcodeGen) and install **Agent Utilities.app** in Applications. The macOS 14+ app connects to the same HTTPS backend as the iPhone; the backend routes each tool to a device that reports it can run it.

Click the menu bar icon → **Settings**, then **Grant permissions**: enable Full Disk Access for Agent Utilities (for Messages and the Notes store; macOS doesn't prompt for it, so the app opens the Full Disk Access list and reveals itself in Finder to drag in), approve automation of Notes, and allow Contacts (optional: shows names instead of phone numbers in Messages results). Setup also registers the app to open at login. Once set up, **Settings** opens a popover with switches for reading Notes, changing Notes and reading Messages, **Control Chrome** and **Allow SSH sessions** (with an **End** button while one is open, also in the menu bar menu), the **Name** agents see for this Mac (empty uses the computer name; `list_devices` shows it and tools accept it as `device`), the server address (`https://` is added if you leave it out) and access token (stored in Keychain), connection status, and Open at login. **Keep Notes syncing** (on by default) keeps the Notes app running hidden, because iCloud Notes only syncs on a Mac while Notes is open; the app checks every 10 minutes and after wake. The app also opts itself out of App Nap so requests are answered promptly. It pings the server every 25 s and replaces a connection that stops answering (a Wi-Fi drop can leave one open on the Mac after the server has closed it), retries every 1–30 s while offline, and reconnects at once when the network comes back or the Mac wakes; requests made while it was offline are delivered when it reconnects.

For the fastest iCloud delivery to a Mac that mostly sits idle:

- Turn off App Nap for Notes, which otherwise delays incoming note changes by a minute or more while Notes is hidden: `defaults write ~/Library/Containers/com.apple.Notes/Data/Library/Preferences/com.apple.Notes NSAppSleepDisabled -bool YES` (needs Full Disk Access for the terminal), then quit and reopen Notes. With it, changes arrive in about 10 s.
- Enable Messages in iCloud, and on the iPhone turn on Settings → Apps → Messages → Text Message Forwarding for the Mac, so SMS/RCS arrive as well as iMessages.
- Keep the Mac awake on power (`sudo pmset -c sleep 0`). A sleeping Mac is reported as not connected.

- **Notes** (`list_note_folders`, `list_notes`, `search_notes`, `get_note`, `create_note`, `update_note`, `move_note`, `delete_note`, `create_note_folder`, `rename_note_folder`, `delete_note_folder`, `show_note`): accounts and nested folders with counts; listing with folder, date, shared and locked filters and snippets; full-text search (all words, any word, phrase or regex) ranked by relevance with excerpts; notes read as Markdown, HTML or text; Markdown written as Notes formatting (headings, bold/italic/strikethrough, code, links, lists, checklists, tables); append, prepend, replace, exact find-and-replace edits and renames, with an optional `expected_modified` conflict check. Deleted notes go to Recently Deleted (folders are emptied note by note first, because deleting a folder through scripting erases its notes). Locked notes can't be read or changed, and notes with attachments other than tables can't be rewritten (it would drop them).
- **Chrome** (**Control Chrome**, off by default), through [OpenCode Browse](https://github.com/anomalyco/browse): agents get every browse tool as `browser_*`: `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_fill`, `browser_type`, `browser_press`, `browser_select`, `browser_hover`, `browser_drag`, `browser_scroll`, `browser_wait_for`, `browser_eval`, `browser_dialog`, `browser_upload` (inline base64 files), `browser_emulate`, `browser_screenshot` and `browser_screenshot_diff` (images come back inline), `browser_network`, `browser_console`, `browser_recording`, `browser_tabs`, `browser_settings`, `browser_webmcp`, `browser_status`, `browser_execute` (a Playwright-style script, many steps in one call), and `browser_handoff`/`browser_demonstrate` (the user finishes a sign-in or shows a step; the server also sends the iPhone a time-sensitive notification). The Mac adds `browser_file`, which returns a file a tool saved or Chrome downloaded: small images inline, anything else as a 24-hour download link from the server. The list comes from browse itself, so new browse tools and options appear without changes here.
  - Setup: turn on **Control Chrome**, click **Install** (the official script, binary only, no agent configs), pick the Chrome **Profile** agents use (a separate one is best), click **Add to Chrome** and add the extension from the Chrome Web Store. The app then pairs Chrome by itself: `browse pair` mints a one-time code and the extension's welcome page, opened with it in that profile, redeems it (**Pair** does it again on demand).
  - The app starts browse's relay (127.0.0.1:19988) in its own process group so it outlives the app, restarts it after a crash or update, and runs browser calls side by side (several agents and tabs at once). A call that finds the paired Chrome closed opens that profile in the background first.
  - Chrome draws nothing while the display sleeps, so screenshots, scrolling and recordings would hang. Before each browser call the app wakes the display and then keeps it from idling to sleep until agents have left Chrome alone for five minutes. This also works with the lid closed.
  - `list_devices` reports Chrome's state (`features.browser`: installed, version, profile, connected, pairing and the next step for the user).
  - Some MCP clients cache the tool list: after turning Control Chrome on, refresh the server there (in Executor, open the Agent Utilities app page).
- **SSH sessions** (**Allow SSH sessions**, off by default): `open_ssh_session` and `close_ssh_session`, see [SSH sessions](#ssh-sessions). `list_devices` shows the switch and how many sessions are open (`features.ssh`).
- **Messages**, read-only (`list_chats`, `search_messages`, `get_chat_messages`, `get_message`, `list_message_attachments`, `get_unread_messages`, `get_message_stats`): conversations with participants resolved to contact names; search with filters for person (name, number, email or `me`), conversation, direction, dates, service, group chats, attachments and read state, plus surrounding context; transcripts with paging; tapbacks summarised on the messages they react to; reply threads, edits and unsends; attachment paths; statistics by contact, conversation, day, week, month, year, weekday, hour or service. Coverage is whatever history is synced to the Mac.

## SSH sessions

With **Allow SSH sessions** on in the Mac app (off by default), an agent with a cloud computer or sandbox shell can work on the Mac with an ordinary `ssh`: shell commands, scripts, git, builds, `scp`, `sftp` and `ssh -L` port forwarding.

```
agent's computer                    your server                         the Mac
ssh ─ ProxyCommand connect.py ──▶ /ssh/<session>/connect ◀── WebSocket ── Agent Utilities ── sshd -i (one per connection)
      (WebSocket, or plain HTTPS                (bytes only)               (dials out)        └─ ssh-guard → sandbox → $SHELL -c …
       requests through a proxy)
```

1. `open_ssh_session` asks the Mac to make a session: its own ed25519 host key and an `sshd` config in `~/Library/Application Support/Agent Utilities/ssh/<id>/`. Nothing listens on the network and macOS's Remote Login stays off.
2. The agent runs the returned `setup` command. The script makes a key pair on its computer, sends the public half to `/ssh/<id>/key` and writes `~/.mac-ssh/<id>/config` (host `mac`, the Mac's host key pinned, shared connections for 10 minutes). The first key wins; a second computer with the same link is refused. Until then the unguessable session id in the link is the only credential, so it's never logged in full.
3. `ssh -F ~/.mac-ssh/<id>/config mac '<command>'` connects through `connect.py`, a stdlib-only Python 3.7+ client, over a WebSocket to the server, or with plain HTTPS requests where a proxy doesn't pass WebSockets. It follows `HTTPS_PROXY`, `NO_PROXY` and the usual CA bundle variables. The server asks the Mac to dial in for each connection, and the Mac starts macOS's own `/usr/sbin/sshd -i` for it as the user. The server only passes encrypted bytes along, with at most 4 MB unacknowledged in each direction. On this Mac, 100 MB went each way in about a second.
4. Sessions end on their own (5 minutes to 8 hours, extendable), with `close_ssh_session`, from **End** in Settings or the menu bar menu, when the switch goes off, or when the app quits. Whatever a session started stops with it, including background jobs and programs that detach.

Every command goes through `ssh-guard` (in the app bundle; `macos/Guard/`) in three layers that share one set of rules:

- **The command text** is read the way a shell reads it: quotes, `~`, `$HOME`, variables, `cd`, pipes, `$( )`, here-documents, `sh -c`, `eval`, `env`, `xargs`, `nohup` and similar, `osascript`'s `do shell script`, and deleting from one line of Python, Node, Ruby or Perl.
- **Stand-ins** for `rm`, `mv`, `chmod`, `find`, `rsync`, `diskutil`, `launchctl`, `defaults` and others come first on the PATH, so scripts are checked with their real arguments once the shell has expanded `*` and variables.
- **A macOS sandbox profile** (`Guard/Profile.swift`) covers everything the session starts, however it's done. It stops changes to the home folder and the folders in it, `~/Library`'s folders, `/Applications` and disks; writes to LaunchAgents, `~/.ssh` (except `known_hosts`), keychains and the app's own files; erasing disks (`storagekitd`'s erase service); admin authorisations (network, security and login settings); `pfctl`, `socketfilterfw`, `tccutil`, `tmutil` and `crontab`; and Apple Events to terminal apps. macOS itself refuses `sudo` and other setuid programs, and launchd takes no jobs from a sandboxed process.

What's blocked: deleting, moving or changing permissions on the home folder, its main folders (Desktop, Documents, Downloads, Library, Pictures…), all their contents at once (`rm -rf ~/Documents/*`; Downloads, the Trash, caches and logs may be cleared), the disk, system folders, `/Applications`, `/Users`, `/Volumes`, iCloud Drive and the Photos library; erasing, partitioning or writing to disks; the firewall; `sudo` and other administrator tools; security settings (`csrutil`, `spctl`, `fdesetup`, `tccutil`, `nvram`, `profiles`); changing network, power or system settings (reading is fine); `launchctl` changes, `crontab` and `at`; Time Machine and its snapshots; reading keychain passwords or deleting keychains; shutting down, restarting or logging out; killing everything (`kill -1`), `loginwindow`, `WindowServer` or Agent Utilities; resetting global preferences; fork bombs; mounting the home folder or the disk into a container; `open` of scripts, `.command` files and terminal apps. The rules started from [Destructive Command Guard](https://github.com/Dicklesworthstone/destructive_command_guard) and macOS's own risky commands; `macos/Tests/GuardTests.swift` checks about 230 commands that must be blocked and 100 everyday ones that must not be.

macOS can't start a sandbox inside another, and some tools use their own. Homebrew's `install`, `reinstall`, `upgrade` and `postinstall` are handed to the app over a socket in the user's temporary folder and run outside the session's sandbox (still inside Homebrew's own, on the agent's input and output, stopped with the session). The stand-ins add `--disable-sandbox` to `swift build`, `test`, `run` and `package`, and `-IDEPackageSupportDisableManifestSandbox=YES` to `xcodebuild`. Chrome and Electron apps need `--no-sandbox`.

Each session also gets an APFS local snapshot when it opens (at most one an hour; macOS removes them after a day), which `tmutil listlocalsnapshots /` lists, and every command, blocked or run, is logged in `~/Library/Logs/Agent Utilities/ssh.log`.

The guard stops accidents and bad judgement: an agent that runs the wrong `rm`, a confused script, a prompt-injected "clean up your home folder". It is not a boundary against a determined attacker, and a session can read and change the user's ordinary files as the user, with the app's Full Disk Access. Agents are told to stop and ask when something is blocked. `open_ssh_session` isn't marked destructive, so Executor doesn't ask for approval each time; change the approval rule in `executor/index.ts` if you want to approve each session.

`macos/Guard/main.swift` also has `ssh-guard check '<command>'`, which says whether a command would be blocked without running it.

## Media downloads

Enable the media Compose overlay to expose `download_media` and `get_media_download`. Agents can select video, audio, or both, choose codecs and containers, clip a segment, and get a direct HTTPS link from the VPS. Source traffic uses the MacBook Air or the iPhone fallback. See the [deployment and proxy setup](ops/media/README.md).
