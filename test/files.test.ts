import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { call, connect, demoConfig, tmpDir, type Connected } from "./helpers.js";

describe("files module (demo folder)", () => {
  let c: Connected;
  before(async () => void (c = await connect(await demoConfig())));
  after(async () => c.close());

  it("files_list lists the root and subfolders", async () => {
    const { data } = await call(c.client, "files_list");
    const names = data.entries.map((e: { path: string }) => e.path);
    assert.ok(names.includes("price-list-2026.md"));
    assert.ok(names.includes("policies"));
  });

  it("files_list recursive finds nested files", async () => {
    const { data } = await call(c.client, "files_list", { recursive: true });
    assert.ok(data.entries.some((e: { path: string }) => e.path === "policies/refund-policy.md"));
  });

  it("files_read returns file text", async () => {
    const { data } = await call(c.client, "files_read", { path: "policies/refund-policy.md" });
    assert.match(data.content, /Labor warranty/);
    assert.equal(data.truncated, false);
  });

  it("files_read pages with offset and max_bytes", async () => {
    const { data } = await call(c.client, "files_read", { path: "price-list-2026.md", max_bytes: 20 });
    assert.equal(data.bytes_returned, 20);
    assert.equal(data.truncated, true);
    const next = await call(c.client, "files_read", { path: "price-list-2026.md", offset: 20, max_bytes: 20 });
    assert.equal(next.data.offset, 20);
  });

  it("files_search matches content with line numbers and file names", async () => {
    const { data } = await call(c.client, "files_search", { query: "net 30" });
    assert.ok(data.results.some((r: { path: string; line?: number }) => r.path === "policies/payment-terms.md" && r.line));
    const byName = await call(c.client, "files_search", { query: "suppliers" });
    assert.ok(byName.data.results.some((r: { match: string }) => r.match === "name"));
  });

  it("files_search honours extensions filter", async () => {
    const { data } = await call(c.client, "files_search", { query: "Coastal", extensions: ["txt"] });
    assert.ok(data.results.length > 0);
    assert.ok(data.results.every((r: { path: string }) => r.path.endsWith(".txt")));
  });
});

describe("files sandbox security", () => {
  let c: Connected;
  let root: string;
  let outside: string;
  before(async () => {
    const base = await tmpDir();
    root = path.join(base, "root");
    outside = path.join(base, "outside");
    await fs.mkdir(path.join(root, "docs"), { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(path.join(root, "docs", "a.txt"), "hello world");
    await fs.writeFile(path.join(root, ".env"), "SECRET=1");
    await fs.writeFile(path.join(root, "image.bin"), Buffer.from([1, 2, 0, 3]));
    await fs.writeFile(path.join(outside, "secret.txt"), "top secret");
    await fs.symlink(outside, path.join(root, "escape"));
    await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
    // A sibling folder whose name starts with the root name must not pass a naive prefix check.
    await fs.mkdir(root + "-evil");
    await fs.writeFile(path.join(root + "-evil", "x.txt"), "evil");
    c = await connect(await demoConfig({ MCP_FILES_ROOT: root }));
  });
  after(async () => c.close());

  for (const bad of ["../outside/secret.txt", "docs/../../outside/secret.txt", "/etc/passwd", "../root-evil/x.txt", "escape/secret.txt", "link.txt"]) {
    it(`blocks read of ${bad}`, async () => {
      const r = await call(c.client, "files_read", { path: bad });
      assert.equal(r.isError, true);
      assert.doesNotMatch(r.text, /top secret|evil|root:/);
    });
  }

  it("blocks listing outside the root and via symlink", async () => {
    assert.equal((await call(c.client, "files_list", { path: ".." })).isError, true);
    assert.equal((await call(c.client, "files_list", { path: "escape" })).isError, true);
  });

  it("symlinks that escape are not listed or searched", async () => {
    const list = await call(c.client, "files_list");
    const names = list.data.entries.map((e: { path: string }) => e.path);
    assert.ok(!names.includes("escape") && !names.includes("link.txt"));
    const search = await call(c.client, "files_search", { query: "top secret" });
    assert.equal(search.data.count, 0);
  });

  it("hides dotfiles by default", async () => {
    const list = await call(c.client, "files_list");
    assert.ok(!list.data.entries.some((e: { path: string }) => e.path === ".env"));
    assert.equal((await call(c.client, "files_read", { path: ".env" })).isError, true);
    assert.equal((await call(c.client, "files_search", { query: "SECRET" })).data.count, 0);
  });

  it("rejects binary files", async () => {
    const r = await call(c.client, "files_read", { path: "image.bin" });
    assert.equal(r.isError, true);
    assert.match(r.text, /binary/i);
  });

  it("still reads legitimate files", async () => {
    assert.equal((await call(c.client, "files_read", { path: "docs/a.txt" })).data.content, "hello world");
  });

  it("MCP_FILES_ALLOW_HIDDEN=true opens dotfiles", async () => {
    const c2 = await connect(await demoConfig({ MCP_FILES_ROOT: root, MCP_FILES_ALLOW_HIDDEN: "true" }));
    try {
      assert.equal((await call(c2.client, "files_read", { path: ".env" })).data.content, "SECRET=1");
    } finally {
      await c2.close();
    }
  });
});
