import {
  boolean,
  defineApp,
  defineProvider,
  event,
  number,
  object,
  router,
  secrets,
  string,
  toolAnnotations,
  withApprovals,
  type Webhook,
  type WebhookContext,
} from "apps"
import { mcpRouter } from "apps/mcp"
import { always } from "apps/operations/approval"

/** Shown to agents beside this app's tools. */
const DESCRIPTION =
  "The user's own devices, through their self-hosted Agent Utilities server: their iPhone (current " +
  "location and location history, arrival/departure triggers at saved places or any place found in Apple Maps, Reminders, contacts, " +
  "notifications (optionally interactive with 2–10 choices), Apple Health and Fitness data (workouts, heart rate, sleep and about 200 more " +
  "types, read-only and live), steps, motion, battery level, device status) and their Macs: MacBook Air (always-on home Mac with " +
  "Apple Notes, Messages, a real Chrome browser through the browser_* tools, and temporary SSH sessions — the default whenever the " +
  "user refers to \"my Mac\", \"my MacBook\" or doesn't specify which Mac) and MacBook Pro (the user's main laptop, with Apple Notes, " +
  "Messages and temporary SSH sessions — use only when the user specifically asks for the MacBook Pro / Pro; call list_devices to " +
  "check which Mac is online). Notifications: prefer plain notifications without " +
  "options by default. Only attach options (2–10 choices) to send_notification when you genuinely need a decision or confirmation " +
  "from the user (for example an approval or a choice that determines what you do next); they appear as native buttons in the iOS " +
  "notification's long-press menu (and in the app sheet). When options are attached, it waits up to wait_seconds (0–20s, default 15s; " +
  "pass 0 to subscribe right away) for a quick reply; if still pending, subscribe to this app's notification.responded event with " +
  "filter prompt = prompt_id (then call get_notification_response once with wait_seconds = 0 in case they answered immediately), or " +
  "poll with get_notification_response. Download videos or audio with download_media, " +
  "then call get_media_download with its job_id until it returns a direct file URL. Place triggers: to act when the " +
  "user arrives at or leaves a place (\"when I get home, remind me to…\"), call create_place_trigger, then " +
  "subscribe to this app's trigger.fired event with the filter trigger = the id it returns. For somewhere that isn't a " +
  "saved place (\"when I get to Chelmsford station\"), look it up with find_location first, and if more than one result " +
  "could be what the user means, ask them to choose before creating the trigger. Battery triggers: to act when the " +
  "iPhone's battery gets low (\"when my battery gets to 15%, text my brother\"), call create_battery_trigger and " +
  "subscribe to trigger.fired in the same way. To put an iPhone app you built on the phone when the Mac can't reach it " +
  "(the user is out or on another network), call install_app and run the command it returns; the user installs it from a " +
  "notification. To work on the Mac from your own computer (shell commands, " +
  "scripts, git, builds, copying files), open_ssh_session gives a temporary ssh connection; the mac-ssh skill explains " +
  "how. Browser fallback: for web " +
  "tasks, prefer your own built-in browser. If a website blocks it (a bot check or CAPTCHA you can't " +
  "clear, \"access denied\", 403/429, a rate limit, a region block or a login wall), switch to the " +
  "browser_* tools: they drive a real Chrome on the user's MacBook in their home, on a home internet " +
  "connection, which sites rarely block. The browser-fallback skill explains how."

/** The Agent Utilities server, as the source of trigger events. Linking it for everyone enables the webhook below. */
const server = defineProvider({
  name: "Agent Utilities server",
  hosts: ["your-host"],
  auth: {
    token: secrets({
      label: "Server access token",
      guide: "Paste your Agent Utilities server's AUTH_TOKEN.",
      fields: object({ token: string({ description: "The server's AUTH_TOKEN." }) }),
    }),
  },
})

/** Raised when a place trigger (create_place_trigger) or a battery trigger (create_battery_trigger) fires. */
const triggerFired = event({
  description:
    "A trigger fired: the user arrived at or left one of their saved places (Home, Work…) or a location found with " +
    "find_location, or their iPhone's battery dropped to a level. Create the trigger with create_place_trigger or " +
    "create_battery_trigger first, then subscribe with the filter trigger = its id so only that trigger wakes you. " +
    "data: trigger_id, kind (arrive, leave or battery), occurred_at (the user's local time), note (what you said you'd " +
    "do), repeat, test (true for test_place_trigger and test_battery_trigger), summary; place for arrive and leave; " +
    "battery_percent, trigger_percent and plugged_in for battery.",
  filters: { trigger: string(), place: string(), kind: string() },
  payload: object({
    trigger_id: string(),
    kind: string(),
    place: string().optional(),
    battery_percent: number().optional(),
    trigger_percent: number().optional(),
    plugged_in: boolean().optional(),
    occurred_at: string(),
    time_zone: string(),
    note: string().optional(),
    repeat: boolean(),
    test: boolean(),
    device: string().optional(),
    summary: string(),
  }),
})

/** Raised when the user picks an option on (or dismisses) an interactive notification sent with send_notification. */
const notificationResponded = event({
  description:
    "The user answered or dismissed an interactive iPhone notification sent via send_notification with options. " +
    "Subscribe with the filter prompt = prompt_id returned by send_notification to be woken as soon as they choose " +
    "(even hours later). data: prompt_id, status (answered or dismissed), option_id, option_label, title, note, " +
    "responded_at (the user's local time), time_zone, device, summary.",
  filters: { prompt: string(), option: string(), status: string() },
  payload: object({
    prompt_id: string(),
    status: string(),
    option_id: string().optional(),
    option_label: string().optional(),
    title: string(),
    note: string().optional(),
    responded_at: string(),
    time_zone: string(),
    device: string().optional(),
    summary: string(),
  }),
})

const requirements = {
  app: { accounts: { server } },
  events: {
    "trigger.fired": triggerFired,
    "notification.responded": notificationResponded,
  },
}

const empty = object({})

/**
 * The server POSTs each fired trigger here, signed with `x-agent-utilities-signature: sha256=<hex HMAC of the body>`.
 * Set the server's EVENTS_WEBHOOK_URL and EVENTS_WEBHOOK_SECRET to this webhook's Callback URL and Signing secret.
 */
const triggerEvents = {
  account: { app: "server" },
  config: empty,
  state: empty,
  setup: {
    instructions:
      "On the Agent Utilities server, set EVENTS_WEBHOOK_URL to the Callback URL and EVENTS_WEBHOOK_SECRET to the Signing secret, then restart it.",
    signingSecret: "executor",
  },
  async handle(ctx, { request, secret }) {
    const bytes = await request.arrayBuffer()
    const signature = request.headers.get("x-agent-utilities-signature") ?? ""
    if (!/^sha256=[a-f0-9]{64}$/.test(signature)) return new Response("Invalid signature", { status: 401 })
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
    const digest = Uint8Array.from(signature.slice(7).match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
    if (!(await crypto.subtle.verify("HMAC", key, digest, bytes))) return new Response("Invalid signature", { status: 401 })

    let body: any
    try {
      body = JSON.parse(new TextDecoder().decode(bytes))
    } catch {
      return new Response("Invalid JSON", { status: 400 })
    }
    // The server retries a delivery for up to 6 hours; anything older is a replay.
    if (!(Date.parse(body?.sent_at) > Date.now() - 24 * 3600_000)) return new Response("Stale event", { status: 400 })
    try {
      // The event id stays the same across the server's retries, so Executor delivers it once.
      if (body?.event === "notification.responded") {
        ctx.events.emit("notification.responded", body.data, {
          id: String(body.id),
          occurredAt: Number(body.occurred_at_ms) || Date.now(),
          filters: {
            prompt: String(body.prompt),
            option: String(body.option ?? ""),
            status: String(body.status ?? "answered"),
          },
        })
      } else {
        ctx.events.emit("trigger.fired", body.data, {
          id: String(body.id),
          occurredAt: Number(body.occurred_at_ms) || Date.now(),
          filters: { trigger: String(body.trigger), place: String(body.place ?? ""), kind: String(body.kind) },
        })
      }
    } catch (error) {
      return new Response(`Invalid event: ${error instanceof Error ? error.message : String(error)}`, { status: 400 })
    }
    return new Response("ok", { status: 200 })
  },
} satisfies Webhook<WebhookContext<typeof requirements, "app">, typeof empty, typeof empty>

export default defineApp(requirements, async ({ signal, cache }) => ({
  tools: withApprovals(
    // The server's own title and instructions are kept; only the description is set here.
    router(
      await mcpRouter({
        // The live app has the server URL with the real token here: Executor rejects query strings, so the token goes in
        // the path. Never commit the real one.
        url: "https://your-host/mcp/YOUR_AUTH_TOKEN",
        cache,
        signal,
      }),
      { description: DESCRIPTION },
    ),
    // Ask before running tools the server marks destructive. Edit this rule to change which tools need approval.
    (tool) => (toolAnnotations(tool)?.destructiveHint === true ? always() : undefined),
  ),
  webhooks: { triggerEvents },
}))
