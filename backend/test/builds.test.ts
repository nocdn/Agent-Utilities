import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import type { Apns, PushOptions } from "../src/apns";
import { AppBuilds, UPLOAD_WINDOW_MS } from "../src/builds";
import { INSTALL_CAPABILITY, notifyBuild } from "../src/buildTools";
import type { Config } from "../src/config";
import { DeviceHub } from "../src/devices";
import { compareVersions, parsePlist, readIpa, standardPng } from "../src/ipa";
import { createMcpHandler } from "../src/mcp";

const UDID = "00008120-000000000000001E";
const ORIGIN = "https://agents.example";
const folders: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "au-builds-"));
  folders.push(dir);
  return dir;
};
afterAll(() => folders.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const plist = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "x">\n<plist version="1.0"><dict>${body}</dict></plist>`;
const entry = (key: string, value: string) => `<key>${key}</key><string>${value}</string>`;

interface AppOptions {
  bundleId?: string;
  name?: string;
  build?: string;
  minimumOS?: string;
  platform?: string;
  devices?: string[] | null;
  extensionDevices?: string[];
  expires?: string;
  signed?: boolean;
  profile?: boolean;
  binary?: boolean;
  padding?: number;
}

/** A pretend app, as a folder; zipped with the system's zip, as the send command does. */
function makeApp(options: AppOptions = {}): string {
  const { bundleId = "com.example.app", name = "Example &amp; Co", build = "7", minimumOS = "26.0", platform = "iphoneos", devices = [UDID], expires = "2099-01-01T00:00:00Z" } = options;
  const app = join(temp(), "Example.app");
  mkdirSync(app);
  writeFileSync(join(app, "Info.plist"), plist(entry("CFBundleIdentifier", bundleId) + entry("CFBundleDisplayName", name) + entry("CFBundleShortVersionString", "1.2") + entry("CFBundleVersion", build) + entry("MinimumOSVersion", minimumOS) + entry("DTPlatformName", platform)));
  if (options.binary) Bun.spawnSync(["plutil", "-convert", "binary1", join(app, "Info.plist")]);
  const profile = (list: string[] | null) =>
    Buffer.concat([
      Buffer.from([0x30, 0x82, 0xff, 0x00]),
      Buffer.from(plist(`<key>ExpirationDate</key><date>${expires}</date>${list ? `<key>ProvisionedDevices</key><array>${list.map((d) => `<string>${d}</string>`).join("")}</array>` : ""}`)),
      Buffer.from([0xa0, 0x82, 0xfe]),
    ]);
  if (options.profile !== false) writeFileSync(join(app, "embedded.mobileprovision"), profile(devices));
  if (options.signed !== false) {
    mkdirSync(join(app, "_CodeSignature"));
    writeFileSync(join(app, "_CodeSignature/CodeResources"), "x");
  }
  if (options.extensionDevices) {
    mkdirSync(join(app, "PlugIns/Widget.appex"), { recursive: true });
    writeFileSync(join(app, "PlugIns/Widget.appex/embedded.mobileprovision"), profile(options.extensionDevices));
  }
  if (options.padding) writeFileSync(join(app, "data.bin"), crypto.getRandomValues(new Uint8Array(Math.min(options.padding, 65536))));
  return app;
}

function makeIpa(options: AppOptions = {}): Blob {
  const app = makeApp(options);
  const work = temp();
  mkdirSync(join(work, "Payload"));
  Bun.spawnSync(["cp", "-R", app, join(work, "Payload/")]);
  expect(Bun.spawnSync(["zip", "-qry", "-X", "app.ipa", "Payload"], { cwd: work }).exitCode).toBe(0);
  return Bun.file(join(work, "app.ipa"));
}

const check = { udids: [UDID], systemVersion: "27.3" };

test("reads who an app is and until when it's signed, from XML and binary property lists", async () => {
  for (const binary of process.platform === "darwin" ? [false, true] : [false]) {
    expect(await readIpa(makeIpa({ binary, extensionDevices: ["another", UDID] }), check)).toEqual({
      bundleId: "com.example.app", name: "Example & Co", version: "1.2", build: "7", minimumOS: "26.0", expiresAt: Date.UTC(2099, 0, 1), icon: undefined,
    });
  }
});

test("a build iOS would refuse is refused first, with the reason", async () => {
  const refused: [AppOptions, string][] = [
    [{ platform: "iphonesimulator" }, "simulator build"],
    [{ platform: "macosx" }, "isn't an iPhone app"],
    [{ signed: false }, "isn't signed"],
    [{ profile: false }, "no provisioning profile"],
    [{ devices: null }, "signed for the App Store"],
    [{ devices: ["someone-else"] }, "isn't in the provisioning profile of the app"],
    [{ extensionDevices: ["someone-else"] }, "isn't in the provisioning profile of Widget.appex"],
    [{ expires: "2020-01-01T00:00:00Z" }, "has expired"],
    [{ minimumOS: "28.0" }, "needs iOS 28.0, and the iPhone has iOS 27.3"],
    [{ bundleId: "../../etc" }, "no valid bundle identifier"],
  ];
  for (const [options, reason] of refused) await expect(readIpa(makeIpa(options), check)).rejects.toThrow(reason);
  // Without a configured UDID, that check is left out.
  expect((await readIpa(makeIpa({ devices: ["someone-else"] }))).build).toBe("7");
});

test("things that aren't apps are refused without crashing", async () => {
  const whole = Buffer.from(await makeIpa().arrayBuffer());
  for (const data of [Buffer.alloc(0), Buffer.from("hello"), Buffer.alloc(100_000, 7), whole.subarray(0, whole.length - 40), whole.subarray(0, 300)]) {
    await expect(readIpa(new Blob([data]), check)).rejects.toThrow("isn't an .ipa");
  }
  // Damaged in every place a byte can be: always an answer, never a hang or a foreign error.
  for (let i = 0; i < whole.length; i += 7) {
    const broken = Buffer.from(whole);
    broken[i] = broken[i]! ^ 0xff;
    try {
      await readIpa(new Blob([broken]), check);
    } catch (error) {
      expect((error as Error).constructor.name).toBe("IpaError");
    }
  }
  expect(() => parsePlist(Buffer.from("bplist00garbage"))).toThrow("can't be read");
  expect(() => parsePlist(Buffer.from("<plist><string>x</string></plist>"))).toThrow("can't be read");
});

test("versions compare by number", () => {
  expect(compareVersions("9.0", "27.3")).toBe(-1);
  expect(compareVersions("27.3", "27.3.0")).toBe(0);
  expect(compareVersions("27.10", "27.3")).toBe(1);
});

test("Apple's PNG variant becomes an ordinary PNG", () => {
  const chunk = (type: string, body: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    return Buffer.concat([length, Buffer.from(type), body, Buffer.alloc(4)]);
  };
  const header = Buffer.from([0, 0, 0, 2, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  // One row: half-transparent red (stored premultiplied, as BGRA) and opaque blue, with the "left" filter on.
  const row = Buffer.from([1, 0, 0, 128, 128, 255, 0, 128, 127]);
  const apple = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("CgBI", Buffer.from([0x50, 0, 0x20, 2])), chunk("IHDR", header), chunk("IDAT", deflateSync(row).subarray(2, -4)), chunk("IEND", Buffer.alloc(0)),
  ]);
  const png = standardPng(apple);
  const at = png.indexOf("IDAT");
  expect([...inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)))]).toEqual([0, 255, 0, 0, 128, 0, 0, 255, 255]);
  expect(standardPng(png)).toBe(png);
  expect(() => standardPng(Buffer.from("GIF89a"))).toThrow();
});

const phoneRequest = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  new Request(`${ORIGIN}${path}`, { method, headers: { "user-agent": "com.apple.appstored/1.0 iOS/27.3", ...headers } });

async function sent(builds: AppBuilds, options: AppOptions = {}, notes?: string, deviceId = "phone") {
  const build = builds.create(deviceId, notes);
  return builds.receive(build.id, makeIpa(options).stream(), 10_000_000, "27.3");
}

test("a sent build is served as iOS's installer wants it, whole or in parts, and its progress is followed", async () => {
  const builds = new AppBuilds(temp(), [UDID]);
  const reserved = builds.create("phone", "Faster <search> & \"more\"");
  expect(builds.state(reserved)).toBe("awaiting_upload");
  expect(builds.serve(reserved.id, "manifest.plist", phoneRequest("/"), ORIGIN).status).toBe(404);
  const ipa = makeIpa({ name: "A &lt;b&gt; &amp; c" });
  const build = await builds.receive(reserved.id, ipa.stream(), 10_000_000, "27.3");
  expect(builds.state(build)).toBe("waiting_for_user");
  const get = (file: string, headers = {}, method = "GET") => builds.serve(build.id, file, phoneRequest(`/builds/${build.id}/${file}`, headers, method), ORIGIN);

  // Looking at the page or checking a link by hand isn't the phone installing.
  const page = await get("").text();
  expect(page).toContain(`itms-services://?action=download-manifest&#38;url=${encodeURIComponent(`${ORIGIN}/builds/${build.id}/manifest.plist`)}`);
  expect(page).not.toContain("<search>");
  expect(page).not.toContain("<b>");
  get("manifest.plist", { "user-agent": "curl/8.7" });
  get("manifest.plist", {}, "HEAD");
  expect(builds.state(build)).toBe("waiting_for_user");

  const manifest = get("manifest.plist");
  expect(manifest.headers.get("content-type")).toStartWith("text/xml");
  const parsed = parsePlist(Buffer.from(await manifest.text())) as any;
  expect(parsed.items[0].metadata).toMatchObject({ "bundle-identifier": "com.example.app", "bundle-version": "7", kind: "software", title: "A <b> & c" });
  expect(parsed.items[0].assets).toHaveLength(1);
  expect(parsed.items[0].assets[0]).toMatchObject({ kind: "software-package", url: `${ORIGIN}/builds/${build.id}/app.ipa` });
  expect(builds.state(build)).toBe("opened");

  const original = Buffer.from(await ipa.arrayBuffer());
  const head = get("app.ipa", {}, "HEAD");
  expect(head.headers.get("content-length")).toBe(String(original.length));
  expect(builds.state(build)).toBe("opened");
  const whole = get("app.ipa");
  expect(whole.status).toBe(200);
  expect(Buffer.from(await whole.arrayBuffer()).equals(original)).toBe(true);
  expect(builds.state(build)).toBe("installing");
  const rest = get("app.ipa", { range: "bytes=100-", "if-range": whole.headers.get("etag")! });
  expect(rest.status).toBe(206);
  expect(rest.headers.get("content-range")).toBe(`bytes 100-${original.length - 1}/${original.length}`);
  expect(Buffer.from(await rest.arrayBuffer()).equals(original.subarray(100))).toBe(true);
  expect(Buffer.from(await get("app.ipa", { range: "bytes=-5" }).arrayBuffer()).equals(original.subarray(-5))).toBe(true);
  expect(get("app.ipa", { range: "bytes=1-2", "if-range": '"other"' }).status).toBe(200);
  expect(get("app.ipa", { range: `bytes=${original.length}-` }).status).toBe(416);

  // A connection that drops shows, and opening it again starts over.
  const cut = new AbortController();
  builds.serve(build.id, "app.ipa", new Request(ORIGIN, { signal: cut.signal }), ORIGIN);
  cut.abort();
  expect(builds.state(build)).toBe("interrupted");
  get("app.ipa", { range: "bytes=100-" });
  expect(builds.state(build)).toBe("installing");
  get("manifest.plist");
  expect(builds.state(build)).toBe("opened");
  expect(get("nope").status).toBe(404);
  expect(get("icon.png").status).toBe(404);
  expect(builds.serve("../../../etc/passwd", "app.ipa", phoneRequest("/"), ORIGIN).status).toBe(404);
});

test("a refused build can be fixed and sent to the same address; a used or expired address can't", async () => {
  const dir = temp();
  const builds = new AppBuilds(dir, [UDID]);
  const { id } = builds.create("phone");
  const send = (data: Blob, limit = 10_000_000) => builds.receive(id, data.stream(), limit, "27.3");
  await expect(send(makeIpa({ devices: ["other"] }))).rejects.toMatchObject({ status: 422, code: "unusable_build" });
  await expect(send(makeIpa(), 100)).rejects.toMatchObject({ status: 413 });
  await expect(builds.receive(id, null, 100)).rejects.toMatchObject({ status: 400 });
  expect(readdirSync(join(dir, "builds", id))).toEqual(["build.json"]);
  const slow = new ReadableStream<Uint8Array>({ async start(c) { await Bun.sleep(80); c.enqueue(new Uint8Array(9)); c.close(); } });
  const first = builds.receive(id, slow, 100);
  await expect(send(makeIpa())).rejects.toMatchObject({ status: 409, code: "busy" });
  await expect(first).rejects.toMatchObject({ status: 422 });
  expect((await send(makeIpa())).name).toBe("Example & Co");
  await expect(send(makeIpa())).rejects.toMatchObject({ status: 409, code: "already_sent" });
  const late = builds.create("phone");
  late.createdAt -= UPLOAD_WINDOW_MS + 1;
  await expect(builds.receive(late.id, makeIpa().stream(), 1e7)).rejects.toMatchObject({ status: 404 });
});

test("the newest builds of each app are kept, survive a restart, and can be deleted", async () => {
  const dir = temp();
  const builds = new AppBuilds(dir, [UDID], 2);
  const ids: string[] = [];
  for (const build of ["1", "2", "3"]) {
    ids.push((await sent(builds, { build })).id);
    await Bun.sleep(2);
  }
  await sent(builds, { bundleId: "com.example.other", build: "9" }, "Other");
  await sent(builds, {}, undefined, "another-phone");
  const abandoned = builds.create("phone");
  abandoned.createdAt -= UPLOAD_WINDOW_MS + 1;
  writeFileSync(join(dir, "builds", abandoned.id, "build.json"), JSON.stringify(abandoned));
  mkdirSync(join(dir, "builds", "stray"));
  expect(builds.list("phone").map((b) => b.build)).toEqual(["9", "3", "2"]);
  expect(existsSync(join(dir, "builds", ids[0]!))).toBe(false);

  const reopened = new AppBuilds(dir, [UDID], 2);
  expect(reopened.list("phone").map((b) => b.build)).toEqual(["9", "3", "2"]);
  expect(reopened.get(abandoned.id)).toBeUndefined();
  expect(existsSync(join(dir, "builds", "stray"))).toBe(false);
  expect(statSync(join(dir, "builds", ids[2]!, "app.ipa")).size).toBeGreaterThan(100);
  expect(reopened.remove(ids[2]!)).toBe(true);
  expect(reopened.remove(ids[2]!)).toBe(false);
  expect(reopened.list("phone").map((b) => b.build)).toEqual(["9", "2"]);
  // An app whose profile ran out can't be installed any more.
  reopened.get(ids[1]!)!.expiresAt = Date.now() - 1;
  expect(reopened.list("phone").map((b) => b.build)).toEqual(["9"]);
  expect(reopened.serve(ids[1]!, "app.ipa", phoneRequest("/"), ORIGIN).status).toBe(404);

  // Past the space budget the oldest go, but never an app's newest.
  const small = new AppBuilds(temp(), [UDID], 5, 1);
  await sent(small, { build: "1" });
  await Bun.sleep(2);
  await sent(small, { build: "2" });
  await sent(small, { bundleId: "com.example.other", build: "3" });
  expect(small.list("phone").map((b) => b.build).sort()).toEqual(["2", "3"]);
});

function setup(capabilities?: string[], push: { ok: boolean; status: number; reason?: string } = { ok: true, status: 200 }) {
  const dir = temp();
  const pushes: { payload: any; options: PushOptions }[] = [];
  const apns = { async send(_token: string, _env: string, payload: any, options: PushOptions) { pushes.push({ payload, options }); return push; } } as unknown as Apns;
  const hub = new DeviceHub(dir, apns);
  const hello = (appVersion: string) => hub.handleMessage({ type: "hello", device: { id: "phone", name: "iPhone", platform: "iOS", systemVersion: "27.3", appVersion }, permissions: {}, push: { token: "t", environment: "sandbox" }, capabilities });
  hello("1.2 (6)");
  const builds = new AppBuilds(dir, [UDID]);
  const mcp = createMcpHandler(hub, { events: {}, defaultTimeoutMs: 1000, userResponseMs: 1000 } as Config, undefined, undefined, builds);
  const request = async (method: string, params: unknown, origin = ORIGIN) =>
    ((await (await mcp(new Request(`${origin}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), origin)).json()) as any).result;
  const call = async (name: string, args: Record<string, unknown> = {}, origin?: string) => (await request("tools/call", { name, arguments: args }, origin)).structuredContent;
  return { hub, builds, pushes, call, request, hello };
}

test("an agent sends a build and follows it, and the phone gets one notification per app", async () => {
  const { hub, builds, pushes, call, request, hello } = setup([INSTALL_CAPABILITY]);
  expect((await request("tools/list", {})).tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["install_app", "get_app_install"]));
  expect((await request("initialize", {})).instructions).toContain("install_app");
  const started = await call("install_app", { notes: "Search works offline" });
  expect(started.send_command).toContain(`${ORIGIN}/builds/${started.install_id}/send`);
  expect((await call("get_app_install", { install_id: started.install_id })).state).toBe("awaiting_upload");

  const bundleId = "bartoszbak.org.agent-utilities";
  const build = await builds.receive(started.install_id, makeIpa({ bundleId }).stream(), 1e7, "27.3");
  await notifyBuild(hub, builds, hub.device("phone")!, build, ORIGIN);
  expect(pushes).toHaveLength(1);
  expect(pushes[0]!.payload).toMatchObject({
    kind: "app_install", build_id: build.id, bundle_id: bundleId,
    aps: { alert: { title: "Example & Co is ready to install", body: "Search works offline" }, "mutable-content": 1, "thread-id": "app-installs" },
  });
  expect(pushes[0]!.payload.url).toBeUndefined();
  expect(pushes[0]!.options.collapseId).toBe(`build-${bundleId}`);

  expect(await call("get_app_install", { install_id: build.id })).toMatchObject({ state: "waiting_for_user", app: "Example & Co 1.2 (7)", install_page: `${ORIGIN}/builds/${build.id}` });
  // Waiting returns as soon as something happens.
  const began = Date.now();
  setTimeout(() => builds.serve(build.id, "manifest.plist", phoneRequest("/"), ORIGIN), 100);
  expect((await call("get_app_install", { install_id: build.id, wait_seconds: 10 })).state).toBe("opened");
  expect(Date.now() - began).toBeLessThan(2000);
  builds.serve(build.id, "app.ipa", phoneRequest("/"), ORIGIN);
  expect((await call("get_app_install", { install_id: build.id })).state).toBe("installing");
  // Agent Utilities says which build it is once it runs again.
  hello("1.2 (7)");
  expect((await call("get_app_install", { install_id: build.id })).state).toBe("installed");
  expect((await call("get_app_install")).builds).toHaveLength(1);
  expect(await call("get_app_install", { install_id: "nope" })).toMatchObject({ code: "not_found" });
});

test("an app too old for the prompt gets a link, and failures are said plainly", async () => {
  const old = setup();
  const { install_id } = await old.call("install_app");
  const build = await old.builds.receive(install_id, makeIpa().stream(), 1e7);
  await notifyBuild(old.hub, old.builds, old.hub.device("phone")!, build, ORIGIN);
  expect(old.pushes[0]!.payload).toMatchObject({ kind: "agent_message", url: `${ORIGIN}/builds/${build.id}`, aps: { alert: { body: "Version 1.2 (7)" } } });
  expect(old.pushes[0]!.payload.build_id).toBeUndefined();
  expect(await old.call("install_app", {}, "http://192.168.1.2:8787")).toMatchObject({ code: "needs_https" });
  expect(await old.call("install_app", { device: "Android" })).toMatchObject({ code: "no_device" });

  const failing = setup([INSTALL_CAPABILITY], { ok: false, status: 410, reason: "Unregistered" });
  const second = await failing.builds.receive((await failing.call("install_app")).install_id, makeIpa().stream(), 1e7);
  await notifyBuild(failing.hub, failing.builds, failing.hub.device("phone")!, second, ORIGIN);
  expect((await failing.call("get_app_install", { install_id: second.id })).message).toContain("couldn't be sent (Unregistered)");
});

test("the server takes a build from the send command, end to end", async () => {
  const dir = temp();
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const server = Bun.spawn(["bun", join(import.meta.dir, "../src/server.ts")], {
    env: { PATH: process.env.PATH!, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dir, AUTH_TOKEN: "secret", IPHONE_UDIDS: `${UDID}, other` }, stdout: "ignore", stderr: "inherit",
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100 && !(await fetch(`${base}/health`).then((r) => r.ok, () => false)); i++) await Bun.sleep(50);
    const auth = { authorization: "Bearer secret" };
    await fetch(`${base}/api/device/messages`, { method: "POST", headers: auth, body: JSON.stringify({ type: "hello", device: { id: "phone", name: "iPhone", platform: "iOS", systemVersion: "27.3" }, permissions: {} }) });
    const response = await fetch(`${base}/mcp`, { method: "POST", headers: { ...auth, "x-forwarded-proto": "https", "x-forwarded-host": "agents.example" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "install_app", arguments: { notes: "It's new" } } }) });
    const { install_id } = ((await response.json()) as any).result.structuredContent;
    const script = join(temp(), "send-app.sh");
    await Bun.write(script, await (await fetch(`${base}/builds/${install_id}/send`)).text());
    const send = async (...args: string[]) => {
      const child = Bun.spawn(["sh", script, ...args], { stdout: "pipe", stderr: "pipe" });
      return { code: await child.exited, out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text() };
    };
    expect(await send()).toMatchObject({ code: 2 });
    expect((await send(script)).err).toContain("Send a .app, .ipa or .xcarchive");
    const wrong = join(temp(), "Wrong one.ipa");
    await Bun.write(wrong, makeIpa({ devices: ["other phone"] }));
    const refused = await send(wrong);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.out)).toMatchObject({ status: "error", code: "unusable_build" });
    const good = join(temp(), "It's fine.ipa");
    await Bun.write(good, makeIpa({ padding: 60_000 }));
    const accepted = await send(good);
    expect(accepted.code).toBe(0);
    expect(JSON.parse(accepted.out)).toMatchObject({ install_id, state: "waiting_for_user", app: "Example & Co 1.2 (7)" });

    // The phone's own list needs the token; the build's files don't.
    expect((await fetch(`${base}/api/device/builds?deviceId=phone`)).status).toBe(401);
    const listed = (await (await fetch(`${base}/api/device/builds?deviceId=phone`, { headers: auth })).json()) as any;
    expect(listed.builds[0]).toMatchObject({ id: install_id, name: "Example & Co", version: "1.2", build: "7", notes: "It's new", state: "waiting_for_user" });
    const app = await fetch(`${base}/builds/${install_id}/app.ipa`);
    expect(app.headers.get("content-length")).toBe(String(Bun.file(good).size));
    expect(Buffer.from(await app.arrayBuffer()).equals(Buffer.from(await Bun.file(good).arrayBuffer()))).toBe(true);
    const partial = await fetch(`${base}/builds/${install_id}/app.ipa`, { headers: { range: "bytes=10-19" } });
    expect([partial.status, partial.headers.get("content-length"), (await partial.arrayBuffer()).byteLength]).toEqual([206, "10", 10]);
    expect((await fetch(`${base}/builds/${install_id}`, { method: "PATCH" })).status).toBe(405);
    const remove = (deviceId: string) => fetch(`${base}/api/device/builds?deviceId=${deviceId}&id=${install_id}`, { method: "DELETE", headers: auth }).then((r) => r.json());
    expect(await remove("someone-else")).toEqual({ ok: false });
    expect(await remove("phone")).toEqual({ ok: true });
    expect((await fetch(`${base}/builds/${install_id}/app.ipa`)).status).toBe(404);
  } finally {
    server.kill();
    await server.exited;
  }
}, 30_000);
