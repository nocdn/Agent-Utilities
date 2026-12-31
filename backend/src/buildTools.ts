import { type AppBuild, type AppBuilds, describeVersion, UPLOAD_WINDOW_MS } from "./builds";
import type { DeviceHub, DeviceRecord } from "./devices";

/** Reported by iPhone builds that open iOS's install prompt from the notification. */
export const INSTALL_CAPABILITY = "install_app";
const MAX_WAIT_SECONDS = 20;

export const buildInstructions =
  "To put an iPhone app you built on the user's phone when it isn't reachable from the Mac (they're out, or on another network), call install_app, then run the command it returns with the path of the signed .app or .ipa. The phone gets a notification; the user taps it, then Install. When xcrun devicectl can reach the phone, install directly instead: it needs nothing from the user.";

/** Tells the phone a build is ready. Newer apps open iOS's prompt from it; older ones show a link to the install page. */
export async function notifyBuild(hub: DeviceHub, builds: AppBuilds, device: DeviceRecord, build: AppBuild, origin: string) {
  const native = device.capabilities?.includes(INSTALL_CAPABILITY) ?? false;
  const result = await hub.sendNotification(device, {
    title: `${build.name} is ready to install`,
    body: build.notes || `Version ${describeVersion(build)}`,
    thread: "app-installs",
    build: { id: build.id, bundleId: build.bundleId!, native },
    url: native ? undefined : `${origin}/builds/${build.id}`,
  });
  builds.noteNotified(build, result);
  return result;
}

export function describeBuild(hub: DeviceHub, builds: AppBuilds, build: AppBuild, origin: string) {
  const device = hub.device(build.deviceId);
  const phone = device?.name ?? "The iPhone";
  const app = build.name && `${build.name} ${describeVersion(build)}`;
  // Agent Utilities itself reports its version when it starts, so its own updates can be confirmed.
  const confirmed = Boolean(build.startedAt && build.bundleId?.endsWith(".agent-utilities") && device?.appVersion === `${build.version} (${build.build})`);
  const state = confirmed ? "installed" : builds.state(build);
  const messages: Record<typeof state, string> = {
    awaiting_upload: "No build has been sent yet. Run the send command from install_app.",
    waiting_for_user: build.notified
      ? `${phone} was sent the notification. The user hasn't opened it yet: they tap it, then Install.`
      : `The notification couldn't be sent${build.notifyError ? ` (${build.notifyError})` : ""}. Give the user install_page to open on the iPhone.`,
    opened: "The user opened it and iOS is asking them to confirm. They still have to tap Install.",
    installing: "The user tapped Install and the phone is downloading it. iOS finishes by itself; the server can't see the end of it, so don't say it's installed unless the user or devicectl confirms it.",
    interrupted: "The user tapped Install, but the download stopped part way (a lost connection, or they cancelled). iOS usually carries on by itself; otherwise they can tap the notification again.",
    installed: `${phone} is running this build.`,
  };
  return {
    status: "ok",
    install_id: build.id,
    state,
    app,
    bundle_id: build.bundleId,
    notes: build.notes,
    device: device?.name,
    sent_at: build.uploadedAt && new Date(build.uploadedAt).toISOString(),
    install_page: build.uploadedAt ? `${origin}/builds/${build.id}` : undefined,
    message: messages[state],
  };
}

export function buildTools(hub: DeviceHub, builds: AppBuilds, deviceProperty: Record<string, unknown>) {
  const failure = (code: string, message: string) => ({ status: "error", code, message });
  return [
    {
      name: "install_app",
      title: "Install an app on the iPhone",
      description:
        "Installs an iPhone app you built on the user's iPhone over the air, wherever the phone is (mobile data included). Use it when the phone can't be reached from the Mac, for example because the user is out; when xcrun devicectl can reach it, install that way instead, as it needs nothing from the user. Returns a send_command: run it where the build is, with the path of the .app (or .ipa or .xcarchive). It checks the build, uploads it and notifies the phone; the user taps the notification, then Install. Build for a real iPhone (xcodebuild -destination 'generic/platform=iOS' -allowProvisioningUpdates) with development or ad hoc signing: simulator, unsigned and App Store builds are refused with the reason. Follow it with get_app_install.",
      inputSchema: {
        type: "object",
        properties: {
          notes: { type: "string", description: "What's new in this build, in a few words, shown in the notification (about four lines fit). Write it for the user, e.g. \"Search now works offline\"." },
          device: deviceProperty,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run: async (args: Record<string, unknown>, origin: string) => {
        const query = typeof args.device === "string" ? args.device : undefined;
        const device = hub.find(query, "send_notification");
        if (!device || device.platform === "macOS") {
          return failure("no_device", query ? `No iPhone matches "${query}". Use list_devices to see registered devices.` : "No iPhone has connected yet. Open the Agent Utilities app on the iPhone and set this server's URL and token in Settings.");
        }
        if (!origin.startsWith("https://")) return failure("needs_https", "iOS only installs apps over HTTPS. Call this through the server's https:// address.");
        const build = builds.create(device.id, typeof args.notes === "string" ? args.notes : undefined);
        const url = `${origin}/builds/${build.id}`;
        return {
          status: "ok",
          install_id: build.id,
          device: device.name,
          send_command: `curl -fsS ${url}/send -o /tmp/send-app.sh && sh /tmp/send-app.sh '<path to the .app>'`,
          upload_url: url,
          expires_at: new Date(build.createdAt + UPLOAD_WINDOW_MS).toISOString(),
          message:
            "Nothing has been sent yet. Run send_command with the path of the signed build; it prints the result. If the build is refused, fix it and run the same command again. (Without a shell script, PUT the .ipa to upload_url.) Each build needs its own install_app call.",
        };
      },
    },
    {
      name: "get_app_install",
      title: "Check an app install",
      description:
        "How far an app sent with install_app got: awaiting_upload, waiting_for_user (notified), opened (iOS is asking), installing (the user tapped Install), interrupted, or installed (only known for Agent Utilities itself). Leave out install_id for the builds the phone can still install, newest first.",
      inputSchema: {
        type: "object",
        properties: {
          install_id: { type: "string", description: "The install_id from install_app." },
          wait_seconds: { type: "number", minimum: 0, maximum: MAX_WAIT_SECONDS, description: `Wait up to this long for the state to change (0–${MAX_WAIT_SECONDS}, default 0).` },
          device: deviceProperty,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (args: Record<string, unknown>, origin: string) => {
        if (args.install_id === undefined) {
          const query = typeof args.device === "string" ? args.device : undefined;
          const device = hub.find(query, "send_notification");
          if (!device) return failure("no_device", "No iPhone matches. Use list_devices to see registered devices.");
          return { status: "ok", device: device.name, builds: builds.list(device.id).slice(0, 25).map((b) => { const { status, message, device: _, ...rest } = describeBuild(hub, builds, b, origin); return rest; }) };
        }
        const missing = failure("not_found", "That install expired or never existed. Builds are kept until newer ones of the same app replace them.");
        const first = builds.get(args.install_id);
        if (!first) return missing;
        const wait = Math.min(Math.max(Number(args.wait_seconds) || 0, 0), MAX_WAIT_SECONDS);
        const deadline = Date.now() + wait * 1000;
        const before = describeBuild(hub, builds, first, origin).state;
        while (true) {
          const build = builds.get(args.install_id);
          if (!build) return missing;
          const now = describeBuild(hub, builds, build, origin);
          if (now.state !== before || Date.now() >= deadline) return now;
          await Bun.sleep(Math.min(500, deadline - Date.now()));
        }
      },
    },
  ];
}
