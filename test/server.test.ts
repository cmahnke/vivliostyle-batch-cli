// test/server.test.ts

// Copyright (c) 2026 Christian Mahnke
// Licensed under the MIT License.

/**
 * Real-HTTP coverage for the static server (src/server.ts): file and viewer
 * serving, the settle gate hold/release/deadline flow and the request
 * resolution helpers. Every test starts the server on a random port and talks
 * to it with fetch — no Chrome involved.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import {
  buildViewerPage,
  decodeRequestPath,
  documentDirectoryUrl,
  looksLikeFileRequest,
  SETTLE_GATE_PATH,
  SETTLE_READY_PATH,
  startStaticServer,
  VIEWER_LIB_PATH,
  VIEWER_PAGE_NAME,
  type SettleReport,
  type StaticServer
} from "../src/server.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let server: StaticServer | null = null;
let tempDir: string | null = null;

afterEach(async () => {
  if (server !== null) await server.close();
  if (tempDir !== null) rmSync(tempDir, { recursive: true, force: true });
  server = null;
  tempDir = null;
});

function newTempDir(): string {
  tempDir = mkdtempSync(join(tmpdir(), "viv-server-test-"));
  return tempDir;
}

function fakeRequest(url: string): IncomingMessage {
  return { url } as unknown as IncomingMessage;
}

// ---------------------------------------------------------------------------
// Serving
// ---------------------------------------------------------------------------

describe("static server (real HTTP)", () => {
  it("serves mapped files with content type and body", async () => {
    const dir = newTempDir();
    writeFileSync(join(dir, "site.css"), "body { color: red }");
    // The virtual path maps onto the CONTENTS of the local directory.
    server = await startStaticServer({ staticMap: { "/css": dir } });

    const response = await fetch(`${server.baseUrl}/css/site.css`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/css");
    expect(await response.text()).toBe("body { color: red }");
  });

  it("404s unknown paths", async () => {
    const dir = newTempDir();
    server = await startStaticServer({ staticMap: { "/": dir } });

    const response = await fetch(`${server.baseUrl}/nope.txt`);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not found");
  });

  it("redirects missing file requests to the mapped origin with fetchMissing, never bare directories", async () => {
    const dir = newTempDir();
    server = await startStaticServer({
      assetBases: [{ urlBase: "https://cdn.example.com/", localBase: dir }],
      fetchMissing: true
    });

    const file = await fetch(`${server.baseUrl}/media/video.mp4`, { redirect: "manual" });
    expect(file.status).toBe(302);
    expect(file.headers.get("location")).toBe("https://cdn.example.com/media/video.mp4");

    const directory = await fetch(`${server.baseUrl}/media/`, { redirect: "manual" });
    expect(directory.status).toBe(404);
  });

  it("does not redirect without fetchMissing", async () => {
    const dir = newTempDir();
    server = await startStaticServer({ assetBases: [{ urlBase: "https://cdn.example.com/", localBase: dir }] });

    const response = await fetch(`${server.baseUrl}/gone.png`, { redirect: "manual" });
    expect(response.status).toBe(404);
  });

  it("serves the entry document once its local path is filled in", async () => {
    const dir = newTempDir();
    writeFileSync(join(dir, "article.html"), "<h1>hello</h1>");
    // The CLI rewrites the document after the server started and fills
    // entry.localPath in by mutation — the handler must see the update.
    const entry = { localPath: null as string | null, sitePath: "/post/article.html" };
    server = await startStaticServer({ entry });

    expect((await fetch(`${server.baseUrl}/post/article.html`)).status).toBe(404);
    entry.localPath = join(dir, "article.html");
    const after = await fetch(`${server.baseUrl}/post/article.html`);
    expect(after.status).toBe(200);
    expect(await after.text()).toContain("hello");
  });

  it("serves the viewer page next to the document with its assets made absolute", async () => {
    const dir = newTempDir();
    const viewerHtml =
      '<!doctype html><html><head><base href="https://viewer.example/lib/"><link href="css/viewer.css"><script src="js/viewer.js"></script></head><body></body></html>';
    const viewerFilePath = join(dir, "viewer-src.html");
    writeFileSync(viewerFilePath, viewerHtml);
    server = await startStaticServer({ viewerFilePath });

    const response = await fetch(`${server.baseUrl}/post/${VIEWER_PAGE_NAME}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain("<base");
    expect(html).toContain(`href="${VIEWER_LIB_PATH}/css/viewer.css"`);
    expect(html).toContain(`src="${VIEWER_LIB_PATH}/js/viewer.js"`);
  });

  it("serves the viewer library under /__viv-viewer", async () => {
    const dir = newTempDir();
    const libDir = join(dir, "lib");
    mkdirSync(join(libDir, "js"), { recursive: true });
    writeFileSync(join(libDir, "js", "viewer.js"), "window.viewer = true;");
    server = await startStaticServer({ viewerLibDir: libDir });

    const response = await fetch(`${server.baseUrl}${VIEWER_LIB_PATH}/js/viewer.js`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("window.viewer = true;");
    expect((await fetch(`${server.baseUrl}${VIEWER_LIB_PATH}/missing.js`)).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Settle gate
// ---------------------------------------------------------------------------

describe("settle gate", () => {
  it("holds the gate request until the page reports ready, then releases it with the gif", async () => {
    newTempDir();
    const settled: SettleReport[] = [];
    server = await startStaticServer({
      settle: { quietMs: 10, deadlineMs: 5000 },
      onSettled: (report) => settled.push(report)
    });

    const held = fetch(`${server.baseUrl}${SETTLE_GATE_PATH}`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));

    const ready = await fetch(`${server.baseUrl}${SETTLE_READY_PATH}?ms=123&reason=quiet`);
    expect(ready.status).toBe(204);

    const gateResponse = await held;
    expect(gateResponse.status).toBe(200);
    expect(gateResponse.headers.get("content-type")).toBe("image/gif");
    expect((await gateResponse.arrayBuffer()).byteLength).toBeGreaterThan(0);

    expect(settled).toHaveLength(1);
    expect(settled[0].reason).toBe("settled");
    expect(settled[0].detail).toMatchObject({ ms: 123, reason: "quiet" });
  });

  it("releases the held request at the deadline", async () => {
    newTempDir();
    const settled: SettleReport[] = [];
    server = await startStaticServer({
      settle: { quietMs: 10, deadlineMs: 100 },
      onSettled: (report) => settled.push(report)
    });

    const startedAt = Date.now();
    const gateResponse = await fetch(`${server.baseUrl}${SETTLE_GATE_PATH}`);
    expect(gateResponse.status).toBe(200);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    expect(settled).toHaveLength(1);
    expect(settled[0].reason).toBe("deadline");
  });
});

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

describe("request helpers", () => {
  it("decodeRequestPath decodes percent escapes and survives broken ones", () => {
    expect(decodeRequestPath(fakeRequest("/a%20b/c.html"))).toBe("/a b/c.html");
    expect(decodeRequestPath(fakeRequest("/a%zz"))).toBe("/a%zz");
    expect(decodeRequestPath(fakeRequest("/"))).toBe("/");
    expect(decodeRequestPath({} as IncomingMessage)).toBe("/");
  });

  it("buildViewerPage prefixes relative asset URLs and strips <base>", () => {
    const html =
      '<html><head><base href="https://viewer.example/lib/"><link href="css/a.css"><script src="js/a.js"></script>' +
      '<img src="https://cdn.example/x.png"><img src="data:image/gif;base64,AAAA"><a href="/top.html">t</a></head><body></body></html>';
    const out = buildViewerPage(html);
    expect(out).not.toContain("<base");
    expect(out).toContain(`href="${VIEWER_LIB_PATH}/css/a.css"`);
    expect(out).toContain(`src="${VIEWER_LIB_PATH}/js/a.js"`);
    expect(out).toContain('src="https://cdn.example/x.png"');
    expect(out).toContain('src="data:image/gif;base64,AAAA"');
    expect(out).toContain('href="/top.html"');
  });

  it("documentDirectoryUrl keeps the directory of the site path", () => {
    expect(documentDirectoryUrl("/post/tag/article.html", "http://127.0.0.1:19876")).toBe("http://127.0.0.1:19876/post/tag/");
    expect(documentDirectoryUrl("/index.html", "http://127.0.0.1:19876")).toBe("http://127.0.0.1:19876/");
  });

  it("looksLikeFileRequest only treats paths with a file part as file requests", () => {
    expect(looksLikeFileRequest("/a/b.css")).toBe(true);
    expect(looksLikeFileRequest("/a/b")).toBe(false);
    expect(looksLikeFileRequest("/a/")).toBe(false);
    expect(looksLikeFileRequest("/")).toBe(false);
  });
});
