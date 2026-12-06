import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanName, FileShelf } from "../src/files";

const stream = (text: string) => new Response(text).body;

test("an upload comes back from its link, with a safe name and disposition", async () => {
  const shelf = new FileShelf(mkdtempSync(join(tmpdir(), "files-")));
  const saved = await shelf.put(stream("hello"), "../../etc/re\"port.html", "text/html", 100);
  expect(saved.name).toBe("report.html");
  expect(saved.path).toMatch(/^\/files\/[A-Za-z0-9_-]{22}\/report\.html$/);
  const response = shelf.serve(saved.path.split("/")[2])!;
  expect(await response.text()).toBe("hello");
  // HTML never renders on the server's origin.
  expect(response.headers.get("content-disposition")).toStartWith("attachment");
  expect(response.headers.get("content-security-policy")).toBe("sandbox");
  const png = await shelf.put(stream("png"), "shot.png", "image/png", 100);
  expect(shelf.serve(png.path.split("/")[2])!.headers.get("content-disposition")).toStartWith("inline");
});

test("links expire, unknown ids and oversized uploads are refused, and space is bounded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "files-"));
  const expired = new FileShelf(dir, -1);
  const old = await expired.put(stream("x"), "a.txt", "text/plain", 100);
  expect(expired.serve(old.path.split("/")[2])).toBeNull();
  const shelf = new FileShelf(mkdtempSync(join(tmpdir(), "files-")), 3600_000, 10);
  expect(shelf.serve("nope")).toBeNull();
  await expect(shelf.put(stream("x".repeat(20)), "big.bin", null, 10)).rejects.toThrow("larger");
  const first = await shelf.put(stream("123456"), "1.txt", null, 100);
  await Bun.sleep(2);
  const second = await shelf.put(stream("123456"), "2.txt", null, 100);
  expect(shelf.serve(first.path.split("/")[2])).toBeNull();
  expect(shelf.serve(second.path.split("/")[2])).not.toBeNull();
  expect(second.mimeType).toBe("application/octet-stream");
});

test("names keep only the file name", () => {
  expect(cleanName("/Users/x/Downloads/Invoice 12.pdf")).toBe("Invoice 12.pdf");
  expect(cleanName("..")).toBe("file");
  expect(cleanName("C:\\temp\\a.png")).toBe("a.png");
});
