/**
 * Reads what iOS checks about an app from its .ipa (a zip), without unpacking it: who it is, which phones it's signed
 * for and until when. A build iOS would refuse is turned down here, where the agent can read why; on the phone it only
 * says "Unable to Install".
 */
import { crc32, deflateSync, inflateRawSync } from "node:zlib";

export interface AppInfo {
  bundleId: string;
  name: string;
  version: string;
  build: string;
  minimumOS?: string;
  /** When the first of its provisioning profiles runs out. */
  expiresAt?: number;
  icon?: Uint8Array;
}

/** Something wrong with the build, in words for the agent. */
export class IpaError extends Error {}

const MAX_DIRECTORY = 64 * 1024 * 1024;
const MAX_ENTRY = 16 * 1024 * 1024;

/** A file on disk or in memory. */
interface Source {
  readonly size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

interface Entry {
  name: string;
  method: number;
  compressed: number;
  size: number;
  offset: number;
}

/** Throws an IpaError if the app isn't signed for one of `udids` (when given) or can't run on `systemVersion`. */
export async function readIpa(file: Source, { udids = [], systemVersion }: { udids?: string[]; systemVersion?: string } = {}): Promise<AppInfo> {
  const entries = await directory(file);
  const roots = [...new Set(entries.flatMap((e) => /^Payload\/[^/]+\.app\/Info\.plist$/.exec(e.name)?.[0] ?? []))];
  if (roots.length !== 1) {
    throw new IpaError("There's no app in it: an .ipa has a Payload folder with one .app inside. Send the .app itself with the send command, which packages it.");
  }
  const root = roots[0]!.slice(0, -"Info.plist".length);
  const find = (name: string) => entries.find((e) => e.name === root + name);

  const info = parsePlist(await read(file, find("Info.plist")!)) as Record<string, any>;
  const text = (key: string) => (typeof info[key] === "string" || typeof info[key] === "number" ? String(info[key]).trim() : "");
  const bundleId = text("CFBundleIdentifier");
  if (!/^[A-Za-z0-9.-]{1,155}$/.test(bundleId)) throw new IpaError("Its Info.plist has no valid bundle identifier.");
  const platforms = [text("DTPlatformName"), ...(Array.isArray(info.CFBundleSupportedPlatforms) ? info.CFBundleSupportedPlatforms : [])].join(" ").toLowerCase();
  if (platforms.includes("simulator")) throw new IpaError("It's a simulator build. Build for a real iPhone: -destination 'generic/platform=iOS'.");
  if (platforms && !platforms.includes("iphoneos")) throw new IpaError("It isn't an iPhone app. Build with -destination 'generic/platform=iOS'.");

  if (!find("_CodeSignature/CodeResources")) throw new IpaError("It isn't signed. Build with signing on (and -allowProvisioningUpdates).");
  // Every extension and watch app has a profile of its own, and one that leaves the phone out fails the whole install.
  const profiles = entries.filter((e) => e.name.startsWith(root) && e.name.endsWith("/embedded.mobileprovision")).slice(0, 40);
  if (!find("embedded.mobileprovision")) {
    throw new IpaError("It has no provisioning profile (an App Store or TestFlight build?). Use development or ad hoc signing.");
  }
  let expiresAt = Infinity;
  for (const entry of profiles) {
    const part = entry.name === `${root}embedded.mobileprovision` ? "The app" : entry.name.split("/").at(-2)!;
    const profile = parseProfile(await read(file, entry));
    const devices: unknown[] = Array.isArray(profile.ProvisionedDevices) ? profile.ProvisionedDevices : [];
    if (profile.ProvisionsAllDevices !== true) {
      if (!devices.length) throw new IpaError(`${part} is signed for the App Store. Use development or ad hoc signing.`);
      if (udids.length && !udids.some((udid) => devices.includes(udid))) {
        throw new IpaError(`The iPhone isn't in the provisioning profile of ${part === "The app" ? "the app" : part}. Rebuild with -allowProvisioningUpdates, so the profile includes every registered device.`);
      }
    }
    const expires = profile.ExpirationDate instanceof Date ? profile.ExpirationDate.getTime() : NaN;
    if (expires <= Date.now()) throw new IpaError(`The provisioning profile of ${part === "The app" ? "the app" : part} has expired. Rebuild with -allowProvisioningUpdates.`);
    if (Number.isFinite(expires)) expiresAt = Math.min(expiresAt, expires);
  }

  const minimumOS = text("MinimumOSVersion") || undefined;
  if (minimumOS && systemVersion && compareVersions(minimumOS, systemVersion) > 0) {
    throw new IpaError(`It needs iOS ${minimumOS}, and the iPhone has iOS ${systemVersion}. Lower the deployment target.`);
  }

  return {
    bundleId,
    name: (text("CFBundleDisplayName") || text("CFBundleName") || root.split("/")[1]!.replace(/\.app$/, "")).slice(0, 80),
    version: (text("CFBundleShortVersionString") || "1.0").slice(0, 40),
    build: (text("CFBundleVersion") || "1").slice(0, 40),
    minimumOS,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
    icon: await icon(file, entries, root, info),
  };
}

/** The largest home screen icon Xcode puts beside the asset catalog. */
async function icon(file: Source, entries: Entry[], root: string, info: Record<string, any>): Promise<Uint8Array | undefined> {
  const names: unknown = info.CFBundleIcons?.CFBundlePrimaryIcon?.CFBundleIconFiles ?? info.CFBundleIconFiles;
  const wanted = (Array.isArray(names) ? names : []).filter((n): n is string => typeof n === "string" && n.length > 0).map((n) => root + n.replace(/\.png$/, ""));
  const found = entries
    .filter((e) => e.name.endsWith(".png") && !e.name.includes("~ipad") && e.size < 2 * 1024 * 1024 && wanted.some((n) => e.name.startsWith(n)))
    .sort((a, b) => b.size - a.size)[0];
  if (!found) return undefined;
  try {
    return standardPng(await read(file, found));
  } catch {
    return undefined;
  }
}

/** -1, 0 or 1, comparing dotted versions number by number. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(".").map((n) => Number.parseInt(n, 10) || 0)) as [number[], number[]];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

// MARK: Zip

async function bytes(file: Source, start: number, end: number): Promise<Buffer> {
  return Buffer.from(await file.slice(start, end).arrayBuffer());
}

/** The zip's central directory: every entry's name, size and place. */
async function directory(file: Source): Promise<Entry[]> {
  const notZip = new IpaError("It isn't an .ipa (a zip file), or the upload was cut short.");
  const tailStart = Math.max(0, file.size - 65_557);
  const tail = await bytes(file, tailStart, file.size);
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > tail.length) throw notZip;
  const size = tail.readUInt32LE(end + 12);
  const offset = tail.readUInt32LE(end + 16);
  if (offset === 0xffffffff || size > MAX_DIRECTORY || offset + size > tailStart + end) throw notZip;
  const data = await bytes(file, offset, offset + size);
  const entries: Entry[] = [];
  for (let at = 0; at + 46 <= data.length && data.readUInt32LE(at) === 0x02014b50; ) {
    const nameLength = data.readUInt16LE(at + 28);
    entries.push({
      name: data.toString("utf8", at + 46, at + 46 + nameLength),
      method: data.readUInt16LE(at + 10),
      compressed: data.readUInt32LE(at + 20),
      size: data.readUInt32LE(at + 24),
      offset: data.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
  }
  if (!entries.length) throw notZip;
  return entries;
}

async function read(file: Source, entry: Entry): Promise<Buffer> {
  const damaged = new IpaError(`${entry.name.split("/").at(-1)} in it is damaged. Package and send the app again.`);
  if (entry.compressed > MAX_ENTRY || entry.size > MAX_ENTRY) throw damaged;
  const header = await bytes(file, entry.offset, entry.offset + 30);
  if (header.length < 30 || header.readUInt32LE(0) !== 0x04034b50) throw damaged;
  const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  const data = await bytes(file, start, start + entry.compressed);
  if (entry.method === 0) return data;
  if (entry.method !== 8) throw damaged;
  try {
    return inflateRawSync(data, { maxOutputLength: MAX_ENTRY });
  } catch {
    throw damaged;
  }
}

// MARK: Property lists

/** A provisioning profile is a signed message with an XML property list inside. */
function parseProfile(data: Buffer): Record<string, any> {
  const start = data.indexOf("<?xml");
  const end = data.indexOf("</plist>", start);
  if (start < 0 || end < 0) throw new IpaError("Its provisioning profile can't be read.");
  return parsePlist(data.subarray(start, end + 8)) as Record<string, any>;
}

export function parsePlist(data: Buffer): unknown {
  try {
    const value = data.toString("latin1", 0, 8) === "bplist00" ? parseBinary(data) : parseXml(data.toString("utf8"));
    if (value === null || typeof value !== "object") throw new Error("not a dictionary");
    return value;
  } catch {
    throw new IpaError("Its Info.plist or provisioning profile can't be read.");
  }
}

function parseXml(xml: string): unknown {
  const tokens = xml.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(\/?)(dict|array|key|string|integer|real|date|data|true|false)\s*(\/?)>([^<]*)/g);
  const unescape = (s: string) =>
    s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(lt|gt|quot|apos|amp));/gi, (_, dec, hex, name) =>
      name ? { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" }[name as "lt"]! : String.fromCodePoint(dec ? Number(dec) : Number.parseInt(hex, 16)));
  let result: unknown;
  const stack: { value: any; key?: string }[] = [];
  const add = (value: unknown) => {
    const parent = stack.at(-1);
    if (!parent) result ??= value;
    else if (Array.isArray(parent.value)) parent.value.push(value);
    else if (parent.key !== undefined) parent.value[parent.key] = value;
  };
  for (const [, close, tag, empty, body = ""] of tokens) {
    if (close) {
      if (tag === "dict" || tag === "array") stack.pop();
      continue;
    }
    switch (tag) {
      case "dict":
      case "array": {
        const value = tag === "dict" ? Object.create(null) : [];
        add(value);
        if (!empty) stack.push({ value });
        break;
      }
      case "key": stack.at(-1)!.key = unescape(body); break;
      case "string": add(empty ? "" : unescape(body)); break;
      case "integer":
      case "real": add(Number(body)); break;
      case "date": add(new Date(body.trim())); break;
      case "data": add(Buffer.from(body, "base64")); break;
      default: add(tag === "true");
    }
  }
  return result;
}

function parseBinary(data: Buffer): unknown {
  const trailer = data.length - 32;
  const offsetSize = data.readUInt8(trailer + 6);
  const refSize = data.readUInt8(trailer + 7);
  const top = Number(data.readBigUInt64BE(trailer + 16));
  const table = Number(data.readBigUInt64BE(trailer + 24));
  const uint = (at: number, size: number) => (size > 6 ? Number(data.readBigUInt64BE(at + size - 8)) : data.readUIntBE(at, size));

  const object = (ref: number, depth: number): unknown => {
    if (depth > 32) throw new Error("too deep");
    let at = uint(table + ref * offsetSize, offsetSize);
    const marker = data.readUInt8(at++);
    const kind = marker >> 4;
    let count = marker & 0xf;
    if (kind >= 4 && kind !== 8 && count === 0xf) {
      const size = 1 << (data.readUInt8(at++) & 0xf);
      count = uint(at, size);
      at += size;
    }
    const refs = (from: number) => Array.from({ length: count }, (_, i) => uint(from + i * refSize, refSize));
    if (count > data.length) throw new Error("bad count");
    switch (kind) {
      case 0x0: return marker === 0x09 ? true : marker === 0x08 ? false : null;
      case 0x1: return uint(at, 1 << count);
      case 0x2: return count === 2 ? data.readFloatBE(at) : data.readDoubleBE(at);
      case 0x3: return new Date(Date.UTC(2001, 0, 1) + data.readDoubleBE(at) * 1000);
      case 0x4: return data.subarray(at, at + count);
      case 0x5: return data.toString("latin1", at, at + count);
      case 0x6: return Buffer.from(data.subarray(at, at + count * 2)).swap16().toString("utf16le");
      case 0x8: return uint(at, count + 1);
      case 0xa:
      case 0xc: return refs(at).map((r) => object(r, depth + 1));
      case 0xd: {
        const values = refs(at + count * refSize);
        const result = Object.create(null);
        refs(at).forEach((key, i) => { result[String(object(key, depth + 1))] = object(values[i]!, depth + 1); });
        return result;
      }
      default: throw new Error("unknown object");
    }
  };
  return object(top, 0);
}

// MARK: Icons

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Xcode stores an app's icons in Apple's own variant of PNG (a CgBI chunk, blue and red swapped, colours premultiplied),
 * which only Apple's decoders read. This turns one into an ordinary PNG; others are returned as they are.
 */
export function standardPng(data: Buffer): Buffer {
  if (!data.subarray(0, 8).equals(PNG)) throw new Error("not a PNG");
  const chunks: { type: string; body: Buffer }[] = [];
  for (let at = 8; at + 12 <= data.length; ) {
    const length = data.readUInt32BE(at);
    chunks.push({ type: data.toString("latin1", at + 4, at + 8), body: data.subarray(at + 8, at + 8 + length) });
    at += 12 + length;
  }
  if (chunks[0]?.type !== "CgBI") return data;
  const header = chunks.find((c) => c.type === "IHDR")!.body;
  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)];
  // Always 8-bit RGBA, not interlaced; anything else isn't worth guessing at.
  if (header[8] !== 8 || header[9] !== 6 || header[12] !== 0 || width > 2048 || height > 2048) throw new Error("unexpected icon format");
  const stride = width * 4;
  const raw = inflateRawSync(Buffer.concat(chunks.filter((c) => c.type === "IDAT").map((c) => c.body)), { maxOutputLength: (stride + 1) * height });
  const pixels = Buffer.alloc((stride + 1) * height);
  let above = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const [left, up, corner] = [x < 4 ? 0 : line[x - 4]!, above[x]!, x < 4 ? 0 : above[x - 4]!];
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
        predicted = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      line[x] = (line[x]! + predicted) & 0xff;
    }
    above = line;
    for (let x = 0; x < stride; x += 4) {
      const alpha = line[x + 3]!;
      const plain = (value: number) => (alpha === 0 ? 0 : Math.min(255, Math.round((value * 255) / alpha)));
      pixels.set([plain(line[x + 2]!), plain(line[x + 1]!), plain(line[x]!), alpha], y * (stride + 1) + 1 + x);
    }
  }
  const chunk = (type: string, body: Buffer) => {
    const named = Buffer.concat([Buffer.from(type, "latin1"), body]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(body.length);
    sum.writeUInt32BE(crc32(named));
    return Buffer.concat([length, named, sum]);
  };
  return Buffer.concat([PNG, chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}
