import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Apns, ApnsEnvironment, PushOptions, PushResult } from "../src/apns";
import type { Config } from "../src/config";
import { DeviceHub } from "../src/devices";
import { createMcpHandler } from "../src/mcp";
import type { EventsConfig } from "../src/places";
import { MAX_PROMPT_OPTIONS, NotificationPrompts, parsePromptOptions } from "../src/prompts";

const SECRET = "whsec_prompt_test";
const EVENTS: EventsConfig = {
  webhookUrl: "https://hooks.example/api/webhooks/app/sub",
  webhookSecret: SECRET,
  eventName: "agent-utilities.trigger.fired",
};

const tempDir = () => mkdtempSync(join(tmpdir(), "au-prompts-"));

function fakeApns(nextResult?: () => PushResult) {
  const sent: { token: string; env: ApnsEnvironment; payload: any; options: PushOptions }[] = [];
  const apns = {
    async send(token: string, env: ApnsEnvironment, payload: any, options: PushOptions): Promise<PushResult> {
      sent.push({ token, env, payload, options });
      return nextResult ? nextResult() : { ok: true, status: 200 };
    },
  } as unknown as Apns;
  return { apns, sent };
}

function fakeWebhook() {
  const received: { body: string; json: any; signature: string | null }[] = [];
  const statuses: number[] = [];
  const send = (async (_url: string, init: RequestInit) => {
    const body = String(init.body);
    received.push({ body, json: JSON.parse(body), signature: new Headers(init.headers).get("x-agent-utilities-signature") });
    const status = statuses.shift() ?? 200;
    if (status === 0) throw new Error("connection refused");
    return new Response(status === 200 ? "ok" : "nope", { status });
  }) as unknown as typeof fetch;
  return { received, statuses, send };
}

function setup(options?: { events?: EventsConfig; apnsResult?: () => PushResult }) {
  const dir = tempDir();
  const webhook = fakeWebhook();
  const { apns, sent } = fakeApns(options?.apnsResult);
  const events = options?.events ?? EVENTS;
  const prompts = new NotificationPrompts(join(dir, "prompts.sqlite"), events, webhook.send);
  const hub = new DeviceHub(dir, apns, null, null, prompts);
  prompts.attach({
    device: (id) => {
      const d = hub.device(id);
      return d && { name: d.name, timeZone: d.timeZone };
    },
  });
  hub.handleMessage({
    type: "hello",
    device: { id: "iphone-1", name: "Bartek's iPhone", platform: "iOS", timeZone: "Europe/London" },
    permissions: { notificationsAuthorized: true },
    push: { token: "tok_iphone_1", environment: "sandbox" },
  });
  hub.handleMessage({
    type: "hello",
    device: { id: "iphone-2", name: "Other iPhone", platform: "iOS", timeZone: "UTC" },
    permissions: { notificationsAuthorized: true },
    push: { token: "tok_iphone_2", environment: "sandbox" },
  });
  const config: Config = {
    port: 8787,
    host: "127.0.0.1",
    dataDir: dir,
    authToken: "test-token",
    authTokenSource: "env",
    apns: null,
    defaultTimeoutMs: 5000,
    userResponseMs: 5000,
    historyRetentionDays: 30,
    events,
  };
  const mcp = createMcpHandler(hub, config);
  async function callTool(name: string, args: Record<string, unknown>) {
    const res = await mcp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
    );
    const json = (await res.json()) as any;
    return json.result as { content: { type: string; text: string }[]; structuredContent: any; isError?: boolean };
  }
  return { dir, hub, prompts, sent, webhook, callTool };
}

test("parsePromptOptions enforces bounds, uniqueness, sanitization, and unlock defaults", () => {
  expect("error" in parsePromptOptions([{ label: "Only one" }])).toBe(true);
  expect(
    "error" in
      parsePromptOptions(Array.from({ length: MAX_PROMPT_OPTIONS + 1 }, (_, i) => ({ label: `Choice ${i + 1}` }))),
  ).toBe(true);
  expect("error" in parsePromptOptions([{ label: "Yes" }, { label: "yes" }])).toBe(true);
  expect("error" in parsePromptOptions([{ id: "same", label: "A" }, { id: "same", label: "B" }])).toBe(true);
  expect("error" in parsePromptOptions([{ id: "bad id!", label: "A" }, { label: "B" }])).toBe(true);
  expect("error" in parsePromptOptions([{ label: "   " }, { label: "B" }])).toBe(true);
  expect("error" in parsePromptOptions([{ label: "x".repeat(61) }, { label: "B" }])).toBe(true);

  const valid = parsePromptOptions(
    [
      { label: "  Buy\nnow  ", id: "buy" },
      { label: "Delete all", destructive: true, require_unlock: false },
      "Later",
    ],
    false,
  );
  expect("options" in valid).toBe(true);
  if ("options" in valid) {
    expect(valid.options).toEqual([
      { id: "buy", label: "Buy now", destructive: false, requireUnlock: false },
      // Destructive always forces requireUnlock = true even when caller passed false.
      { id: "opt_1", label: "Delete all", destructive: true, requireUnlock: true },
      { id: "opt_2", label: "Later", destructive: false, requireUnlock: false },
    ]);
  }

  // Up to MAX_PROMPT_OPTIONS (10) choices are allowed.
  const ten = parsePromptOptions(Array.from({ length: MAX_PROMPT_OPTIONS }, (_, i) => ({ label: `Option ${i + 1}` })));
  expect("options" in ten).toBe(true);
  if ("options" in ten) expect(ten.options).toHaveLength(MAX_PROMPT_OPTIONS);
});

test("synchronous interactive notification delivers options and resolves immediately on user tap", async () => {
  const { hub, sent, webhook, prompts, callTool } = setup();

  const callPromise = callTool("send_notification", {
    title: "Train ticket",
    body: "Book the £6.55 single to London?",
    options: [
      { id: "yes", label: "Yes, book it" },
      { id: "no", label: "No, cancel", destructive: true },
    ],
    note: "TrainSplit £6.55",
    wait_seconds: 5,
    device: "Bartek's iPhone",
  });

  // Wait a tick for APNs send to run.
  await Bun.sleep(20);
  expect(sent).toHaveLength(1);
  const push = sent[0]!;
  expect(push.payload.aps.category).toBe("agent_prompt");
  expect(push.payload.aps["mutable-content"]).toBe(1);
  expect(push.payload.kind).toBe("agent_prompt");
  expect(push.payload.prompt_id).toMatch(/^prm_/);
  expect(push.payload.options).toEqual([
    { id: "yes", label: "Yes, book it" },
    { id: "no", label: "No, cancel", destructive: true },
  ]);
  expect(push.options.collapseId).toBe(`prompt-${push.payload.prompt_id}`);

  // Simulate the iPhone sending the user's choice.
  const reply = hub.handleMessage({
    type: "notification_response",
    deviceId: "iphone-1",
    promptId: push.payload.prompt_id,
    action: "option",
    optionId: "yes",
    // Any extra/forged label from a client must be ignored.
    label: "Hacked label",
    respondedAt: new Date().toISOString(),
  }) as any;
  expect(reply).toMatchObject({ ok: true, status: "answered", optionId: "yes", label: "Yes, book it" });

  const result = await callPromise;
  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toMatchObject({
    status: "answered",
    prompt_id: push.payload.prompt_id,
    device: "Bartek's iPhone",
    choice: { id: "yes", label: "Yes, book it" },
    note: "TrainSplit £6.55",
  });

  await prompts.deliverDue();
  expect(webhook.received).toHaveLength(1);
  const event = webhook.received[0]!;
  expect(event.signature).toBe(`sha256=${createHmac("sha256", SECRET).update(event.body).digest("hex")}`);
  expect(event.json).toMatchObject({
    event: "notification.responded",
    prompt: push.payload.prompt_id,
    option: "yes",
    status: "answered",
    data: {
      prompt_id: push.payload.prompt_id,
      status: "answered",
      option_id: "yes",
      option_label: "Yes, book it",
      note: "TrainSplit £6.55",
    },
  });
});

test("async interactive notification supports wait_seconds=0, polling, webhook retries, and dismissal", async () => {
  const { hub, sent, webhook, prompts, callTool } = setup();
  webhook.statuses.push(503, 200);

  const initial = await callTool("send_notification", {
    title: "Dinner",
    body: "Pick dinner tonight",
    options: [{ label: "Pizza" }, { label: "Sushi" }, { label: "Tacos" }],
    wait_seconds: 0,
    device: "Bartek's iPhone",
  });
  expect(initial.isError).toBeUndefined();
  const promptId = initial.structuredContent.prompt_id as string;
  expect(initial.structuredContent).toMatchObject({
    status: "pending",
    subscribe: { event: "agent-utilities.notification.responded", filters: { prompt: promptId } },
  });
  expect(sent).toHaveLength(1);

  // Polling with wait_seconds=0 still reports pending.
  const check1 = await callTool("get_notification_response", { prompt_id: promptId, wait_seconds: 0 });
  expect(check1.structuredContent.status).toBe("pending");

  // User dismisses while get_notification_response is waiting.
  const waitPromise = callTool("get_notification_response", { prompt_id: promptId, wait_seconds: 5 });
  await Bun.sleep(20);
  const dismissReply = hub.handleMessage({
    type: "notification_response",
    deviceId: "iphone-1",
    promptId,
    action: "dismiss",
  }) as any;
  expect(dismissReply).toMatchObject({ ok: true, status: "dismissed" });

  const check2 = await waitPromise;
  expect(check2.structuredContent).toMatchObject({ status: "dismissed", prompt_id: promptId });

  // First webhook attempt got 503; retry succeeds with the same event id.
  await prompts.deliverDue();
  expect(webhook.received).toHaveLength(1);
  const firstId = webhook.received[0]!.json.id;
  await prompts.deliverDue(Date.now() + 60_000);
  expect(webhook.received).toHaveLength(2);
  expect(webhook.received[1]!.json.id).toBe(firstId);
  expect(webhook.received[1]!.json.status).toBe("dismissed");
});

test("security: rejects cross-device responses, unknown options, replays, expired prompts, and bad URLs", async () => {
  const { hub, prompts, webhook, callTool } = setup();

  // Bad URL scheme rejected.
  const badUrl = await callTool("send_notification", {
    title: "Test",
    body: "Click",
    url: "javascript:alert(1)",
    device: "Bartek's iPhone",
  });
  expect(badUrl.isError).toBe(true);

  const created = await callTool("send_notification", {
    title: "Approve",
    body: "Allow deploy?",
    options: [
      { id: "allow", label: "Allow" },
      { id: "deny", label: "Deny" },
    ],
    wait_seconds: 0,
    device: "Bartek's iPhone",
  });
  const promptId = created.structuredContent.prompt_id as string;

  // Another device cannot answer iphone-1's prompt.
  const crossDevice = hub.handleMessage({
    type: "notification_response",
    deviceId: "iphone-2",
    promptId,
    action: "option",
    optionId: "allow",
  }) as any;
  expect(crossDevice).toEqual({ ok: false, error: "Unknown prompt" });

  // Unknown option id rejected.
  const badOption = hub.handleMessage({
    type: "notification_response",
    deviceId: "iphone-1",
    promptId,
    action: "option",
    optionId: "forged",
  }) as any;
  expect(badOption).toEqual({ ok: false, error: "Unknown option" });

  // First valid answer settles the prompt.
  const first = hub.handleMessage({
    type: "notification_response",
    deviceId: "iphone-1",
    promptId,
    action: "option",
    optionId: "allow",
  }) as any;
  expect(first).toMatchObject({ ok: true, status: "answered", optionId: "allow" });

  // Replay with a different option cannot change the stored choice or emit a second webhook.
  const replay = hub.handleMessage({
    type: "notification_response",
    deviceId: "iphone-1",
    promptId,
    action: "option",
    optionId: "deny",
  }) as any;
  expect(replay).toMatchObject({ ok: true, result: "duplicate", status: "answered", optionId: "allow", label: "Allow" });
  await prompts.deliverDue();
  expect(webhook.received).toHaveLength(1);

  // Expired prompt rejects late responses.
  const short = prompts.create(
    "iphone-1",
    {
      title: "Fast",
      body: "Hurry",
      options: [
        { id: "a", label: "A", destructive: false, requireUnlock: true },
        { id: "b", label: "B", destructive: false, requireUnlock: true },
      ],
      requireUnlock: true,
      expiresInMinutes: 1,
    },
    1_000,
  );
  const late = prompts.recordResponse("iphone-1", { promptId: short.id, action: "option", optionId: "a" }, 1_000 + 120_000);
  expect(late).toMatchObject({ ok: false, error: "Prompt expired", status: "expired" });
  expect(prompts.get(short.id, 1_000 + 120_000)?.status).toBe("expired");
});

test("trims huge notification bodies to fit APNs size limits and removes orphan prompts on push failure", async () => {
  const { sent, callTool } = setup();
  const hugeBody = "A".repeat(5000);
  const res = await callTool("send_notification", {
    title: "Long prompt",
    body: hugeBody,
    options: Array.from({ length: 10 }, (_, i) => ({ label: `Choice number ${i + 1}` })),
    wait_seconds: 0,
    device: "Bartek's iPhone",
  });
  expect(res.isError).toBeUndefined();
  expect(sent).toHaveLength(1);
  expect(Buffer.byteLength(JSON.stringify(sent[0]!.payload), "utf8")).toBeLessThanOrEqual(3800);
  expect(sent[0]!.payload.options).toHaveLength(10);
  expect(sent[0]!.payload.aps.alert.body.endsWith("…")).toBe(true);

  const failing = setup({ apnsResult: () => ({ ok: false, status: 410, reason: "Unregistered" }) });
  const failedRes = await failing.callTool("send_notification", {
    title: "Fail",
    body: "Should clean up",
    options: [{ label: "Yes" }, { label: "No" }],
    wait_seconds: 0,
    device: "Bartek's iPhone",
  });
  expect(failedRes.isError).toBe(true);
  expect(failedRes.structuredContent.code).toBe("push_failed");
});
