// test/pdf-render.test.ts

// Copyright (c) 2026 Christian Mahnke
// Licensed under the MIT License.

/**
 * Coverage for the render helpers in src/render/pdf.ts that need no Chrome:
 * the pagination-progress bridge contract (jsdom), the throttled progress
 * logger and the viewer URL builder. The race regression test at the bottom
 * drives the real puppeteer wiring and skips without a browser binary.
 */

import { describe, it, expect, vi } from "vitest";
import { JSDOM } from "jsdom";
import puppeteer from "puppeteer-core";
import {
  buildProgressBridgeScript,
  buildViewerUrl,
  createProgressLogger,
  registerPaginationProgress,
  type PaginationProgress
} from "../src/render/pdf.js";
import { collectSystemFontUsage } from "../src/render/fonts.js";
import { resolveBrowserExecutable } from "../src/render/chrome.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type BridgeWindow = {
  coreViewer?: { addListener: (type: string, listener: (event: unknown) => void) => void };
  __vivProgressBridge?: boolean;
  __vivProgressReport?: (payload: PaginationProgress) => void;
  setInterval: (fn: () => void, ms: number) => number;
  clearInterval: (id: number) => void;
  eval: (script: string) => unknown;
};

/**
 * jsdom window whose interval timers are manual, so the bridge's 10ms poll
 * fires exactly when the test decides — no timing dependence.
 */
function bridgeWindow(): {
  window: BridgeWindow;
  fireTimers: () => void;
  timerCount: () => number;
  clearedCount: () => number;
} {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://example.test/", runScripts: "outside-only" });
  const window = dom.window as unknown as BridgeWindow;
  const timers: Array<() => void> = [];
  const cleared = new Set<number>();
  window.setInterval = (fn: () => void): number => {
    timers.push(fn);
    return timers.length;
  };
  window.clearInterval = (id: number): void => {
    cleared.add(id);
  };
  const fireTimers = (): void => {
    for (let index = 0; index < timers.length; index++) {
      if (!cleared.has(index + 1)) timers[index]();
    }
  };
  return { window, fireTimers, timerCount: () => timers.length, clearedCount: () => cleared.size };
}

// ---------------------------------------------------------------------------
// Pagination progress bridge
// ---------------------------------------------------------------------------

describe("pagination progress bridge", () => {
  it("attaches the listener synchronously when coreViewer exists at document start", () => {
    const { window, timerCount, clearedCount } = bridgeWindow();
    const addListener = vi.fn();
    window.coreViewer = { addListener };
    const report = vi.fn();
    window.__vivProgressReport = report;
    window.eval(buildProgressBridgeScript());

    expect(addListener).toHaveBeenCalledTimes(1);
    expect(addListener.mock.calls[0][0]).toBe("paginationprogress");
    // The poll interval was scheduled once and cleared immediately: nothing
    // keeps polling after a successful attach.
    expect(timerCount()).toBe(1);
    expect(clearedCount()).toBe(1);

    const listener = addListener.mock.calls[0][1] as (event: unknown) => void;
    listener({ fraction: 0.5, pages: 3, href: "doc.html", extra: "dropped" });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({ fraction: 0.5, pages: 3, href: "doc.html" });
  });

  it("polls until coreViewer appears, then attaches exactly once", () => {
    const { window, fireTimers } = bridgeWindow();
    const addListener = vi.fn();
    window.eval(buildProgressBridgeScript());

    expect(addListener).not.toHaveBeenCalled();
    fireTimers();
    expect(addListener).not.toHaveBeenCalled();

    window.coreViewer = { addListener };
    fireTimers();
    expect(addListener).toHaveBeenCalledTimes(1);

    fireTimers();
    expect(addListener).toHaveBeenCalledTimes(1);
  });

  it("is idempotent per document", () => {
    const { window } = bridgeWindow();
    const addListener = vi.fn();
    window.coreViewer = { addListener };
    window.eval(buildProgressBridgeScript());
    window.eval(buildProgressBridgeScript());
    expect(addListener).toHaveBeenCalledTimes(1);
  });

  it("survives a missing __vivProgressReport binding", () => {
    const { window } = bridgeWindow();
    const listeners: Array<(event: unknown) => void> = [];
    window.coreViewer = { addListener: (_type, listener) => listeners.push(listener) };
    window.eval(buildProgressBridgeScript());
    expect(() => listeners[0]?.({ fraction: 1, pages: 1, href: "doc.html" })).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Throttled progress logger
// ---------------------------------------------------------------------------

describe("createProgressLogger", () => {
  it("throttles within 10% steps and always emits the final event", () => {
    const events: PaginationProgress[] = [];
    const logger = createProgressLogger((progress) => events.push(progress));
    const event = (fraction: number, pages: number): PaginationProgress => ({ fraction, pages, href: "doc.html" });

    logger(event(0.09, 2)); // step 0 — equal to the initial watermark, suppressed
    logger(event(0.15, 3)); // step 1 — emits
    logger(event(0.19, 4)); // step 1 — suppressed
    logger(event(0.96, 5)); // step 9 — emits
    logger(event(1, 6)); // final — emits although the step is unchanged

    expect(events.map((progress) => progress.fraction)).toEqual([0.15, 0.96, 1]);
    expect(events[events.length - 1].pages).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// Viewer URL builder
// ---------------------------------------------------------------------------

describe("buildViewerUrl", () => {
  it("joins parameters into the URL fragment and emits a bare URL without them", () => {
    expect(buildViewerUrl("http://s/v.html", {})).toBe("http://s/v.html");
    expect(buildViewerUrl("http://s/v.html", { src: "http://s/doc.html", bookMode: false })).toBe(
      "http://s/v.html#src=http://s/doc.html&bookMode=false"
    );
  });

  it("escapes ampersands and skips undefined and empty values", () => {
    expect(buildViewerUrl("http://s/v.html", { src: "http://s/a.html?x=1&y=2" })).toBe("http://s/v.html#src=http://s/a.html?x=1%26y=2");
    expect(buildViewerUrl("http://s/v.html", { src: undefined, style: "", renderAllPages: true })).toBe(
      "http://s/v.html#renderAllPages=true"
    );
  });
});

// ---------------------------------------------------------------------------
// Race regression: real puppeteer wiring
// ---------------------------------------------------------------------------

describe("registerPaginationProgress (real Chrome)", () => {
  it("delivers the events of a fast document because the bridge is registered before navigation", async (ctx) => {
    const executablePath = resolveBrowserExecutable();
    if (executablePath === null) {
      ctx.skip(true, "pagination progress wiring test needs a Chrome/Chromium binary");
    }
    const browser = await puppeteer.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage();
      const events: PaginationProgress[] = [];
      expect(await registerPaginationProgress(page, (progress) => events.push(progress))).toBe(true);

      // The document defines coreViewer and dispatches both events ~50ms
      // later — the shape of a document that paginates quickly. The bridge
      // attaches the listener within 10ms of coreViewer existing, so both
      // events arrive; a listener attached after the navigation (the previous
      // implementation) lost this race in CI and saw an empty stream.
      const html = `<script>
        window.coreViewer = { addListener: function (type, fn) { window.__vivListener = fn; } };
        setTimeout(function () {
          window.__vivListener({ fraction: 0.5, pages: 2, href: "doc.html" });
          window.__vivListener({ fraction: 1, pages: 4, href: "doc.html" });
        }, 50);
      </script>`;
      await page.goto(`data:text/html,${encodeURIComponent(html)}`);

      await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 10_000 });
      expect(events).toEqual([
        { fraction: 0.5, pages: 2, href: "doc.html" },
        { fraction: 1, pages: 4, href: "doc.html" }
      ]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// System font detection: real rendering
// ---------------------------------------------------------------------------

describe("collectSystemFontUsage (real Chrome)", () => {
  it("reports elements whose text painted with a locally resolved font", async (ctx) => {
    const executablePath = resolveBrowserExecutable();
    if (executablePath === null) {
      ctx.skip(true, "system font detection test needs a Chrome/Chromium binary");
    }
    const browser = await puppeteer.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage();
      // The webfont URL refuses connections, so the glyphs of .fallback paint
      // with the fallback system font — the exact case --no-system-fonts
      // catches. The hidden paragraph paints zero glyphs and must not report.
      const html = `<!doctype html><html><head><style>
        @font-face { font-family: MissingFont; src: url(https://127.0.0.1:1/none.woff2) format("woff2"); }
        .fallback { font-family: MissingFont, serif; }
      </style></head><body class="t">
        <p class="fallback">fallback text</p>
        <p class="hidden" style="display:none">hidden text</p>
      </body></html>`;
      await page.goto(`data:text/html,${encodeURIComponent(html)}`);
      // Let the (failing) font load settle before reading rendered fonts.
      await page.evaluate(() => document.fonts.ready);

      const findings = await collectSystemFontUsage(page);

      expect(findings).toHaveLength(1);
      expect(findings[0].selector).toBe("body.t > p.fallback");
      expect(findings[0].text).toBe("fallback text");
      expect(findings[0].fontFamily).toContain("MissingFont");
      expect(findings[0].fonts.length).toBeGreaterThan(0);
      for (const font of findings[0].fonts) {
        // Locally resolved, not the (unavailable) webfont.
        expect(font.isCustomFont).toBe(false);
        expect(font.glyphCount).toBeGreaterThan(0);
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});
