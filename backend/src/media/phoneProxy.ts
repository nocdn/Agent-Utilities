import { createServer, type Socket } from "node:net";
import type { ServerWebSocket } from "bun";

type Phone = ServerWebSocket<{ proxyDevice?: string; proxyJob?: string }>;
interface Channel {
  id: number;
  socket: Socket;
  device: Phone;
  connect: boolean;
  first: Buffer;
  ready: boolean;
}

const RESPONSE_OK = "HTTP/1.1 200 Connection Established\r\n\r\n";
const FAILED = "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

export class PhoneProxy {
  private phone?: Phone;
  private channels = new Map<number, Channel>();
  private nextId = 1;

  constructor(path: string) {
    const server = createServer(socket => this.accept(socket));
    server.on("error", err => console.error("[media] iPhone proxy listener:", err.message));
    server.listen(path);
    server.unref();
  }

  connect(phone: Phone) {
    this.phone?.close(4000, "Replaced by the active iPhone");
    this.phone = phone;
  }

  finishCompletedJob(isFinished: (id: string) => boolean) {
    const ws = this.phone;
    const id = ws?.data.proxyJob;
    if (ws && id && isFinished(id)) {
      ws.sendText(JSON.stringify({ type: "finished", id: 0 }));
      this.disconnect(ws);
    }
  }

  disconnect(phone: Phone) {
    if (this.phone === phone) this.phone = undefined;
    for (const channel of this.channels.values()) {
      if (channel.device === phone) channel.socket.destroy();
    }
  }

  message(phone: Phone, raw: string | Buffer) {
    if (phone !== this.phone) return;
    if (typeof raw === "string") {
      let message: { type?: string; id?: number };
      try { message = JSON.parse(raw); } catch { return; }
      const channel = this.channels.get(message?.id ?? 0);
      if (!channel) return;
      if (message.type === "ready" && !channel.ready) {
        channel.ready = true;
        if (channel.connect) channel.socket.write(RESPONSE_OK);
        this.toPhone(channel, channel.first);
        channel.first = Buffer.alloc(0);
        channel.socket.resume();
      } else if (message.type === "close") {
        if (!channel.ready) channel.socket.end(FAILED);
        else channel.socket.end();
      }
      return;
    }
    if (raw.length <= 4 || raw.length > 65540) return;
    const channel = this.channels.get(raw.readUInt32BE(0));
    if (!channel?.ready) return;
    if (channel.socket.writableLength > 4 * 1024 * 1024) channel.socket.destroy();
    else channel.socket.write(raw.subarray(4));
  }

  private accept(socket: Socket) {
    const device = this.phone;
    if (!device || this.channels.size >= 24) { socket.end(FAILED); return; }
    let channel: Channel | undefined;
    let header = Buffer.alloc(0);
    socket.setTimeout(45000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      if (!channel) return;
      this.channels.delete(channel.id);
      device.sendText(JSON.stringify({ type: "close", id: channel.id }));
    });
    socket.on("data", (data: Buffer) => {
      if (channel) {
        this.toPhone(channel, data);
        return;
      }
      header = Buffer.concat([header, data]);
      const split = header.indexOf("\r\n\r\n");
      if (split < 0 && header.length <= 32768) return;
      if (split < 0 || split > 32768) { socket.end(FAILED); return; }
      const [request, ...headers] = header.subarray(0, split).toString("latin1").split("\r\n");
      const auth = headers.find(line => /^proxy-authorization: basic /i.test(line));
      const authorization = auth ? Buffer.from(auth.split(" ").pop()!, "base64").toString() : "";
      if (device.data.proxyJob && authorization !== device.data.proxyJob + ":proxy") {
        socket.end(FAILED);
        return;
      }

      const match = /^(CONNECT|GET|HEAD) (\S+) HTTP\/1\.[01]$/.exec(request ?? "");
      const connect = match?.[1] === "CONNECT";
      const url = match ? URL.parse(connect ? "http://" + match[2] : match[2]!) : null;
      const port = Number(url?.port || 80);
      if (!url || url.protocol !== "http:" || !url.hostname || url.username || url.password || ![80,443,8080,8443].includes(port) ||
          (connect && (url.pathname !== "/" || url.search || url.hash))) { socket.end(FAILED); return; }

      const trailing = header.subarray(split + 4);
      const allowed = /^(accept(?:-encoding|-language)?|range|user-agent|referer|origin|cookie|authorization|if-modified-since|if-none-match):/i;
      const forwarded = connect ? trailing : Buffer.from([
        match![1] + " " + url.pathname + url.search + " HTTP/1.1",
        "Host: " + url.host,
        "Connection: close",
        ...headers.filter(line => allowed.test(line)), "", "",
      ].join("\r\n"), "latin1");
      const id = this.nextId++;
      channel = { id, socket, device, connect, first: forwarded, ready: false };
      this.channels.set(id, channel);
      socket.pause();
      device.sendText(JSON.stringify({ type: "open", id, host: url.hostname, port }));
    });
  }

  private toPhone(channel: Channel, data: Buffer) {
    for (let offset = 0; offset < data.length; offset += 65536) {
      const part = data.subarray(offset, offset + 65536);
      const message = Buffer.allocUnsafe(part.length + 4);
      message.writeUInt32BE(channel.id);
      part.copy(message, 4);
      if (channel.device.sendBinary(message) === 0) { channel.socket.destroy(); return; }
    }
  }
}
