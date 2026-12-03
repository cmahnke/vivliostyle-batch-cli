// test/render-chrome.test.ts

// Copyright (c) 2026 Christian Mahnke
// Licensed under the MIT License.

/**
 * Coverage for the browser lookup in src/render/chrome.ts: cache-directory
 * detection, the @puppeteer/browsers cache layout and the executable
 * precedence (explicit > CHROME_PATH > cache > system). Environment and file
 * system state are isolated per test.
 */

import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromeArgs, findCachedBrowser, puppeteerCacheDir, resolveBrowserExecutable } from "../src/render/chrome.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A fake @puppeteer/browsers cache entry: <cache>/chrome/<build>/<flavour>/
 * Google Chrome for Testing.app/…/Google Chrome for Testing — the layout the
 * lookup walks (two directory levels below `chrome`, then the fixed binary
 * path). Only existence is checked, so the binary is an empty file.
 */
function fakeCache(root: string): string {
  const binary = join(
    root,
    "chrome",
    "mac_arm-140.0.7223",
    "chrome-mac-arm64",
    "Google Chrome for Testing.app",
    "Contents",
    "MacOS",
    "Google Chrome for Testing"
  );
  mkdirSync(join(binary, ".."), { recursive: true });
  writeFileSync(binary, "#!/bin/sh\n", { mode: 0o755 });
  return binary;
}

/** An empty existing file — enough for existsSync-based checks. */
function fakeFile(dir: string, name: string): string {
  const path = join(dir, name);
  writeFileSync(path, "");
  return path;
}

const savedEnv: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key];
});

// ---------------------------------------------------------------------------
// Cache directory
// ---------------------------------------------------------------------------

describe("puppeteerCacheDir", () => {
  it("honours PUPPETEER_CACHE_DIR and defaults to the home cache", () => {
    setEnv("PUPPETEER_CACHE_DIR", "/custom/cache");
    expect(puppeteerCacheDir()).toBe("/custom/cache");
    setEnv("PUPPETEER_CACHE_DIR", undefined);
    expect(puppeteerCacheDir()).not.toBe("/custom/cache");
    expect(puppeteerCacheDir()).toContain("puppeteer");
  });
});

// ---------------------------------------------------------------------------
// Cached browser lookup
// ---------------------------------------------------------------------------

describe("findCachedBrowser", () => {
  it("finds a Chrome build in the @puppeteer/browsers cache layout", () => {
    const root = mkdtempSync(join(tmpdir(), "viv-chrome-cache-"));
    try {
      setEnv("PUPPETEER_CACHE_DIR", root);
      const binary = fakeCache(root);
      expect(findCachedBrowser()).toBe(binary);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns null without a cache directory", () => {
    const root = mkdtempSync(join(tmpdir(), "viv-chrome-empty-"));
    try {
      setEnv("PUPPETEER_CACHE_DIR", root);
      expect(existsSync(join(root, "chrome"))).toBe(false);
      expect(findCachedBrowser()).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Executable precedence
// ---------------------------------------------------------------------------

describe("resolveBrowserExecutable", () => {
  it("prefers the explicit argument over CHROME_PATH and the cache", () => {
    const dir = mkdtempSync(join(tmpdir(), "viv-chrome-precedence-"));
    try {
      const explicit = fakeFile(dir, "explicit-chrome");
      const viaEnv = fakeFile(dir, "env-chrome");
      const cacheRoot = join(dir, "cache");
      setEnv("PUPPETEER_CACHE_DIR", cacheRoot);
      const cached = fakeCache(cacheRoot);
      setEnv("CHROME_PATH", viaEnv);

      expect(resolveBrowserExecutable(explicit)).toBe(explicit);
      expect(resolveBrowserExecutable()).toBe(viaEnv);
      setEnv("CHROME_PATH", undefined);
      expect(resolveBrowserExecutable()).toBe(cached);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores candidates that do not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "viv-chrome-missing-"));
    try {
      setEnv("PUPPETEER_CACHE_DIR", join(dir, "no-cache"));
      setEnv("CHROME_PATH", join(dir, "no-binary"));
      // The system browser (if any) is the last resort.
      const resolved = resolveBrowserExecutable(join(dir, "no-explicit"));
      expect(resolved === null || existsSync(resolved)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Chrome flags
// ---------------------------------------------------------------------------

describe("chromeArgs", () => {
  it("ships the headless rendering flags and appends the extras last", () => {
    const args = chromeArgs(["--my-flag", "--other=1"]);
    expect(args).toContain("--use-angle=swiftshader");
    expect(args).toContain("--disable-web-security");
    expect(args).toContain("--hide-scrollbars");
    expect(args.slice(-2)).toEqual(["--my-flag", "--other=1"]);
  });
});
