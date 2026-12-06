/**
 * Tools a device declares itself, instead of the fixed list in mcp.ts. The Mac app forwards the tools of
 * OpenCode Browse (its local browser relay) this way, so every browse tool and option reaches agents without
 * this server knowing them in advance. Each toolset carries a prefix (e.g. "browser_") that keeps its tool
 * names apart from the server's own.
 */

export interface DeviceToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export interface DeviceToolset {
  prefix: string;
  /** Who provides the tools, e.g. "OpenCode Browse". */
  source: string;
  version?: string;
  /** Usage notes for agents, with tool names written in backticks. */
  instructions?: string;
  tools: DeviceToolSpec[];
}

export interface ToolContent {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

const PREFIX = /^[a-z][a-z0-9]{0,15}_$/;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_TOOLSETS = 4;
const MAX_TOOLS = 100;
const MAX_TEXT = 12_000;
const MAX_SCHEMA = 60_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Keeps only well-formed toolsets and tools from a device's hello; anything malformed is dropped. */
export function sanitizeToolsets(raw: unknown): DeviceToolset[] {
  if (!Array.isArray(raw)) return [];
  const toolsets: DeviceToolset[] = [];
  for (const entry of raw.slice(0, MAX_TOOLSETS)) {
    if (!isObject(entry) || typeof entry.prefix !== "string" || !PREFIX.test(entry.prefix)) continue;
    if (!Array.isArray(entry.tools)) continue;
    const tools: DeviceToolSpec[] = [];
    for (const tool of entry.tools.slice(0, MAX_TOOLS)) {
      if (!isObject(tool) || typeof tool.name !== "string" || !TOOL_NAME.test(tool.name)) continue;
      if (!isObject(tool.inputSchema) || JSON.stringify(tool.inputSchema).length > MAX_SCHEMA) continue;
      const output = isObject(tool.outputSchema) && JSON.stringify(tool.outputSchema).length <= MAX_SCHEMA ? tool.outputSchema : undefined;
      tools.push({
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description.slice(0, MAX_TEXT) : "",
        inputSchema: tool.inputSchema,
        ...(output ? { outputSchema: output } : {}),
      });
    }
    toolsets.push({
      prefix: entry.prefix,
      source: typeof entry.source === "string" ? entry.source.slice(0, 80) : "device",
      ...(typeof entry.version === "string" ? { version: entry.version.slice(0, 40) } : {}),
      ...(typeof entry.instructions === "string" ? { instructions: entry.instructions.slice(0, MAX_TEXT) } : {}),
      tools,
    });
  }
  return toolsets;
}

/** The schema an agent sees: the device's own, plus `device` to pick which device runs it. */
export function withDeviceProperty(schema: Record<string, unknown>, deviceProperty: Record<string, unknown>): Record<string, unknown> {
  const properties = isObject(schema.properties) ? schema.properties : {};
  if ("device" in properties) return schema;
  return { ...schema, type: "object", properties: { ...properties, device: deviceProperty } };
}

/** Tools that only read: the agent's client can run them without asking. */
const READ_ONLY = new Set(["status", "snapshot", "screenshot", "screenshot_diff", "wait_for"]);

export function annotationsFor(name: string): Record<string, unknown> {
  return { readOnlyHint: READ_ONLY.has(name), destructiveHint: false, openWorldHint: true };
}

function positive(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * How long the server waits for the device. Browser calls can take longer than other commands: a handoff waits for
 * the user (600 s by default), `execute` runs a script (60 s by default) and most tools take a `timeout` in
 * milliseconds. The device's own limit plus a margin, at least 90 s and at most 15 minutes.
 */
export function deviceToolTimeoutMs(tool: string, args: Record<string, unknown>): number {
  const base = 90_000;
  const cap = 15 * 60_000;
  let wait = Math.max(positive(args.timeout), positive(args.timeoutMs), positive(args.timeoutSeconds) * 1000);
  wait += positive(args.ms);
  if ((tool === "handoff" || tool === "demonstrate") && !args.timeoutSeconds) wait = Math.max(wait, 600_000);
  if (tool === "execute") {
    if (args.timeoutMs === 0) return cap;
    if (!args.timeoutMs) wait = Math.max(wait, 60_000);
  }
  return Math.min(cap, Math.max(base, wait + 30_000));
}

/** A device's reply as an MCP tool result: its text and image content as given, or the reply as JSON. */
export function toolOutput(result: unknown): { content: ToolContent[]; structuredContent?: Record<string, unknown>; isError?: boolean } {
  if (isObject(result) && Array.isArray(result.content)) {
    const content: ToolContent[] = [];
    for (const item of result.content) {
      if (!isObject(item)) continue;
      if (item.type === "text" && typeof item.text === "string") content.push({ type: "text", text: item.text });
      else if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
        content.push({ type: "image", data: item.data, mimeType: item.mimeType });
      }
    }
    if (content.length === 0) content.push({ type: "text", text: "(no output)" });
    return {
      content,
      ...(isObject(result.structuredContent) ? { structuredContent: result.structuredContent } : {}),
      ...(result.isError === true ? { isError: true } : {}),
    };
  }
  return { content: [{ type: "text", text: JSON.stringify(result ?? null, null, 2) }] };
}

/** Rewrites `tool` names written in backticks to their prefixed names, leaving every other backticked word alone. */
export function prefixToolNames(text: string, toolset: DeviceToolset): string {
  const names = new Set(toolset.tools.map((t) => t.name));
  return text.replace(/`([a-z][a-z0-9_]*)`/g, (match, name: string) => (names.has(name) ? `\`${toolset.prefix}${name}\`` : match));
}
