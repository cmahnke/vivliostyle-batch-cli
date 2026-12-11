// src/render/pdf.ts

// Copyright (c) 2026 Christian Mahnke
// Licensed under the MIT License.

/**
 * PDF rendering on top of the Vivliostyle viewer and Chrome's print-to-PDF.
 *
 * The viewer page is served by our own static server (see src/server.ts), so
 * the document's origin — and therefore the base URI of the scripts the page
 * runs — is the site we serve, not an internal viewer base.
 *
 * Printed pages run through the post-processing step (see
 * src/render/pdf-postprocess.ts), which stamps the document metadata and
 * applies the requested PDF/A or PDF/X labeling.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import puppeteer, { type ElementHandle, type Frame, type Page } from "puppeteer-core";
import { PDFDocument } from "pdf-lib";
import log from "loglevel";
import { chromeArgs, resolveBrowserExecutable } from "./chrome.js";
import { collectSystemFontUsage, formatSystemFontViolations } from "./fonts.js";
import { postProcessPdf } from "./pdf-postprocess.js";
import { describeLabel, validateLabeledPdf } from "./pdf-validate.js";
import { runVeraPdf } from "./verapdf.js";
import type { PdfLabel } from "./xmp.js";

export type ViewerParams = Record<string, string | number | boolean | undefined>;

/** URL of the viewer page, with the publication and layout parameters. */
export function buildViewerUrl(viewerPageUrl: string, params: ViewerParams): string {
  const parts: string[] = [];

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue;
    parts.push(`${key}=${String(value).replaceAll("&", "%26")}`);
  }

  const query = parts.join("&");
  return query === "" ? viewerPageUrl : `${viewerPageUrl}#${query}`;
}

export type RenderPdfRequest = {
  /** Absolute URL of the document on our static server. */
  documentUrl: string;
  /** Absolute URL of the viewer page on our static server. */
  viewerPageUrl: string;
  /** Absolute path of the PDF to write. */
  output: string;
  viewerParams?: ViewerParams;
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
  doi?: string;
  url?: string;
  language?: string;
  /** ISO 8601 creation date; overrides the one the print backend wrote. */
  created?: string;
  /** ISO 8601 modification date; overrides the one the print backend wrote. */
  modified?: string;
  /** Standards labeling applied to the printed PDF (PDF/A or PDF/X). */
  pdfLabel?: PdfLabel;
  /** Run the built-in compliance checks for the label (default: on). */
  validate?: boolean;
  /** Additionally run the verapdf binary against the output. */
  verapdf?: boolean;
  /**
   * Verify the printed layout used downloaded webfonts only and fail when
   * locally installed (system) fonts painted glyphs (from `--no-system-fonts`).
   */
  noSystemFonts?: boolean;
  /** ICC profile embedded as the OutputIntent; required whenever a label is set. */
  iccProfile?: Uint8Array;
  iccProfileName?: string;
  /** Hard limit for the whole render. */
  timeoutMs?: number;
  /** Wait for the page to report that it settled before printing. */
  waitForSettle?: boolean;
  /**
   * Redraw canvas/WebGL content at `clientSize * canvasScale` backing pixels
   * before printing (layout/CSS size unchanged). Values `<= 1` skip the step.
   * Wired from `--pixel-ratio` so `--pixel-ratio 2` stays sharp past 96dpi.
   */
  canvasScale?: number;
  /** Pause after the upscale call so charts can repaint (default 500ms). */
  canvasSettleMs?: number;
  /**
   * Scroll every opt-in iframe (`window.__vivRasterizeIframes`) into the
   * viewport and hold for this many milliseconds before capturing, so lazy
   * embeds (Google Maps/Street View fetch their tiles only while they
   * consider themselves visible) paint instead of racing a blank shell.
   * Default 1500; `0` disables the sweep.
   */
  iframeWarmupMs?: number;
  /**
   * Re-capture an iframe until its screenshot stops being a near-uniform
   * (blank) image, for at most this many milliseconds per iframe.
   * Default 10000.
   */
  iframeBlankTimeoutMs?: number;
  /**
   * Called with the viewer's `paginationprogress` events while the document is
   * paginated: `{ fraction, pages, href }` — rendered share (0–1, monotonic),
   * page count so far and the spine item being paginated. Requires nothing but
   * a Vivliostyle viewer that exposes `window.coreViewer`.
   */
  onProgress?: (progress: PaginationProgress) => void;
  chromeExecutable?: string;
  extraChromeArgs?: string[];
};

export type RenderPdfResult = {
  output: string;
  bytes: number;
  pageCount: number;
  settle: { reason: string; waitedMs: number } | null;
};

/** Payload of the Vivliostyle viewer's `paginationprogress` event. */
export type PaginationProgress = {
  /** Rendered share of the document, 0–1, monotonically increasing. */
  fraction: number;
  /** Pages laid out so far. */
  pages: number;
  /** Source of the spine item currently being paginated. */
  href: string;
};

/**
 * Forwards `paginationprogress` events from `window.coreViewer` to Node.
 *
 * The viewer dispatches the event on its own event target (v2.44.0+); a
 * puppeteer function binding carries the payloads across the page boundary.
 * Both halves are installed BEFORE navigation: `exposeFunction` makes the
 * binding available from the first document, and the bridge script attaches
 * the listener the moment `coreViewer` exists. A document can finish
 * paginating before the Node side would get to react — late attachment loses
 * every event of short documents (seen as an empty progress stream in CI).
 */
export async function registerPaginationProgress(page: Page, onProgress: (progress: PaginationProgress) => void): Promise<boolean> {
  try {
    await page.exposeFunction("__vivProgressReport", (payload: PaginationProgress) => onProgress(payload));
    await page.evaluateOnNewDocument(buildProgressBridgeScript());
    return true;
  } catch (err) {
    log.trace("pagination progress unavailable", err instanceof Error ? err.message : String(err));
    return false;
  }
}

/**
 * Runs at document start (via `evaluateOnNewDocument`): polls for
 * `window.coreViewer` and attaches the `paginationprogress` listener as soon
 * as it exists — well before the Node side could observe it. Idempotent per
 * document, and inert until the viewer script defines `coreViewer`.
 */
export function buildProgressBridgeScript(): string {
  return `(function(){
  if (window.__vivProgressBridge) return;
  window.__vivProgressBridge = true;
  function report(event) {
    try {
      window.__vivProgressReport({ fraction: event.fraction, pages: event.pages, href: event.href });
    } catch (e) {}
  }
  function attach() {
    var viewer = window.coreViewer;
    if (!viewer || typeof viewer.addListener !== "function") return;
    viewer.addListener("paginationprogress", report);
    clearInterval(timer);
  }
  var timer = setInterval(attach, 10);
  attach();
})();`;
}

/** Throttled progress logger: steps of ≥10% fraction plus the final event. */
export function createProgressLogger(onProgress: (progress: PaginationProgress) => void): (progress: PaginationProgress) => void {
  let lastReported = 0;
  return (progress) => {
    const step = Math.floor(progress.fraction * 10);
    const isFinal = progress.fraction >= 1;
    if (!isFinal && step === lastReported) return;
    lastReported = step;
    onProgress(progress);
  };
}

const DEFAULT_TIMEOUT_MS = 300_000;

/**
 * Injected via `evaluateOnNewDocument` so it runs in EVERY frame before its
 * own scripts — including cross-origin embeds (google maps/street view
 * iframes), which the HTML-injected runtime script cannot reach. Without
 * `preserveDrawingBuffer` their WebGL canvases print as cleared (white)
 * buffers even though the browser shows them composited.
 */
export function buildGlPreserveScript(): string {
  return `(function(){
  if (window.__vivGlPreserve) return;
  window.__vivGlPreserve = true;
  try {
    var origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      if (typeof type === "string" && /^webgl/.test(type)) {
        attrs = Object.assign({}, attrs || {});
        attrs.preserveDrawingBuffer = true;
        return origGetContext.call(this, type, attrs);
      }
      return origGetContext.call(this, type, attrs);
    };
  } catch (e) {}
})();`;
}

/** The wrapper owns the producer/creator entries of every PDF it prints. */
const TOOL_IDENTITY = "vivliostyle-batch-cli";

function pdfMetadata(request: RenderPdfRequest) {
  return {
    ...(request.title === undefined ? {} : { title: request.title }),
    ...(request.author === undefined ? {} : { author: request.author }),
    ...(request.subject === undefined ? {} : { subject: request.subject }),
    ...(request.keywords === undefined ? {} : { keywords: request.keywords }),
    ...(request.doi === undefined ? {} : { doi: request.doi }),
    ...(request.url === undefined ? {} : { url: request.url }),
    ...(request.language === undefined ? {} : { language: request.language }),
    ...(request.created === undefined ? {} : { created: request.created }),
    ...(request.modified === undefined ? {} : { modified: request.modified }),
    creator: TOOL_IDENTITY,
    producer: TOOL_IDENTITY
  };
}

type SettleState = { reason: string; at: number };

export type FrameRenderCapability = {
  url: string;
  ready: boolean;
  fixture: string | null;
  webgl: boolean;
  webgl2: boolean;
  webgpu: boolean;
  canvasCount: number;
  canvases: string;
  iframeCount: number | null;
  dpr: number;
  resized: string | null;
  /** A-Frame scenes materialized into 2D overlay canvases for print. */
  materialized?: number;
  /** Scene-graph state at print time (debug aid). */
  sceneDiag?: string | null;
};

/**
 * Runs inside one frame (viewer window or a document/iframe within it):
 * scrolls JS-painted elements into view so out-of-process iframes rasterize,
 * reports GPU capabilities and canvas sizes, and — when the page exposes the
 * `window.__vivResize(factor)` hook — redraws at HiDPI backing resolution.
 *
 * Blindly rewriting `canvas.width` here would blank WebGL contexts without
 * `preserveDrawingBuffer`, so generic canvases are left for the page to redraw
 * via the dispatched `resize` event; only the explicit hook changes pixels.
 */
export function buildFrameProbeScript(factor: number): string {
  return `(async function(factor){
  function nextFrame(){ return new Promise(function(r){ requestAnimationFrame(function(){ requestAnimationFrame(r); }); }); }
  var canvases = Array.prototype.slice.call(document.querySelectorAll("canvas"));
  var iframes = Array.prototype.slice.call(document.querySelectorAll("iframe"));
  canvases.forEach(function(c){ try{ c.scrollIntoView({block:"nearest"}); }catch(e){} });
  iframes.forEach(function(f){ try{ f.scrollIntoView({block:"nearest"}); }catch(e){} });
  function canvasSizes(){
    return Array.prototype.slice.call(document.querySelectorAll("canvas")).map(function(c){
      return c.width+"x"+c.height+"@"+Math.round(c.clientWidth)+"x"+Math.round(c.clientHeight);
    }).join(",");
  }
  var resized = null;
  if (factor > 1 && typeof window.__vivResize === "function") {
    try { window.__vivResize(factor); } catch(e){ resized = "error:"+String(e); }
  }
  try { window.dispatchEvent(new Event("resize")); } catch(e){}
  // Bridge the viewer's broken page lifecycle. A-Frame scenes can end up
  // loaded-but-never-playing in the paginated tree (render loop, default
  // lights and asset loads all missed their window) while the same page
  // renders fine in a real browser. Start the scene's own loop and give
  // collapsed scenes a box (their display:block stylesheet does not reach
  // the re-parented tree, so unsized unknown elements stay inline).
  try {
    var bridgeScenes = document.querySelectorAll("a-scene");
    for (var bi = 0; bi < bridgeScenes.length; bi++) {
      var bridgeScene = bridgeScenes[bi];
      if (!bridgeScene.isPlaying && typeof bridgeScene.play === "function") {
        try { bridgeScene.play(); } catch (e) {}
      }
      if (bridgeScene.clientWidth === 0 || bridgeScene.clientHeight === 0) {
        var sized = bridgeScene.parentElement;
        while (sized && (sized.clientWidth === 0 || sized.clientHeight === 0)) sized = sized.parentElement;
        if (sized) {
          bridgeScene.style.display = "block";
          bridgeScene.style.width = sized.clientWidth + "px";
          bridgeScene.style.height = sized.clientHeight + "px";
          if (typeof bridgeScene.resize === "function") bridgeScene.resize();
        }
      }
    }
    await nextFrame();
  } catch(e){}
  // Give each scene what it needs to render like the browser does, then
  // materialize its WebGL canvas into a 2D overlay (2D canvases always
  // survive print-to-PDF): re-kick unloaded assets, swap unlit materials for
  // flat ones when no lights exist, render, and blit synchronously.
  var materialized = 0;
  var sceneDiag = "";
  try {
    var scenes = document.querySelectorAll("a-scene");
    for (var si = 0; si < scenes.length; si++) {
      var sceneEl = scenes[si];
      // The viewer clones scenes into its page boxes; only the VISIBLE one
      // (with a box) is what the PDF will show. The hidden original's render
      // would materialize nothing.
      if (!(sceneEl.clientWidth > 0 && sceneEl.clientHeight > 0)) continue;
      if (!sceneEl.renderer || !sceneEl.camera) continue;
      try {
        var gltfEl = sceneEl.querySelector("[gltf-model]");
        if (gltfEl) {
          var gmObj = gltfEl.object3D;
          sceneDiag += " gmKids=" + gmObj.children.length + "/" + (gltfEl.components["gltf-model"] ? String(gltfEl.components["gltf-model"].model !== null) : "nocomp");
        }
        sceneDiag += " tree=" + sceneEl.object3D.children.map(function (c) { return c.type + (c.children ? ":" + c.children.length : ""); }).join("|").slice(0, 110);
      } catch (e) {
        sceneDiag += " diagErr " + String(e).slice(0, 50);
      }
      try {
        var assetItems = sceneEl.querySelectorAll("a-asset-item");
        var assetWaits = [];
        for (var ai = 0; ai < assetItems.length; ai++) {
          var assetEl = assetItems[ai];
          if (assetEl.hasLoaded) continue;
          assetWaits.push(
            new Promise(function (resolve) {
              var settled = false;
              var finish = function () {
                if (settled) return;
                settled = true;
                resolve();
              };
              assetEl.addEventListener("loaded", finish, { once: true });
              assetEl.addEventListener("error", finish, { once: true });
              setTimeout(finish, 8000);
              var src = assetEl.getAttribute("src");
              if (src) assetEl.setAttribute("src", src);
            })
          );
        }
        if (assetWaits.length > 0) {
          await Promise.race([Promise.all(assetWaits), new Promise(function (r) { setTimeout(r, 9000); })]);
        }
      } catch (e) {}
      try {
        var lightsFound = 0;
        sceneEl.object3D.traverse(function (n) { if (n.isLight) lightsFound++; });
        if (lightsFound === 0) {
          var basicCtor = null;
          sceneEl.object3D.traverse(function (n) {
            if (n.isMesh && n.material && n.material.isMeshBasicMaterial && basicCtor === null) basicCtor = n.material.constructor;
          });
          if (basicCtor) {
            sceneEl.object3D.traverse(function (n) {
              if (!n.isMesh || !n.material || n.material.isMeshBasicMaterial) return;
              try {
                var m = n.material;
                var flat = new basicCtor({ color: m.color ? m.color.clone() : undefined });
                flat.side = m.side;
                flat.transparent = m.transparent;
                flat.opacity = m.opacity;
                if (m.map) flat.map = m.map;
                n.material = flat;
              } catch (e) {}
            });
          }
        }
      } catch(e){}
      try {
        sceneEl.renderer.render(sceneEl.object3D, sceneEl.camera);
        var glCanvas = sceneEl.canvas;
        if (!glCanvas || glCanvas.width === 0 || glCanvas.height === 0) continue;
        var overlay = document.createElement("canvas");
        overlay.setAttribute("data-viv-gl-overlay", "");
        overlay.width = glCanvas.width;
        overlay.height = glCanvas.height;
        overlay.style.position = "absolute";
        overlay.style.pointerEvents = "none";
        overlay.style.width = glCanvas.clientWidth + "px";
        overlay.style.height = glCanvas.clientHeight + "px";
        var cr = glCanvas.getBoundingClientRect();
        var pr = (glCanvas.offsetParent || document.body).getBoundingClientRect();
        overlay.style.left = cr.left - pr.left + "px";
        overlay.style.top = cr.top - pr.top + "px";
        overlay.style.zIndex = "1";
        (glCanvas.parentNode || document.body).appendChild(overlay);
        overlay.getContext("2d").drawImage(glCanvas, 0, 0);
        // Empty capture = the scene never initialized in this tree (its
        // framework lifecycle was lost to the viewer's re-parenting). Replace
        // it with a fresh copy: the custom-element upgrade re-runs the full
        // framework lifecycle (assets, lights, render loop) in the now-sized
        // tree.
        var empty = true;
        try {
          var dd = overlay.getContext("2d").getImageData(0, 0, overlay.width, overlay.height).data;
          for (var di = 3; di < dd.length; di += 256) {
            if (dd[di] > 0) {
              empty = false;
              break;
            }
          }
        } catch (e) {
          empty = false;
        }
        if (empty) {
          var fresh = sceneEl.cloneNode(true);
          sceneEl.parentNode.replaceChild(fresh, sceneEl);
          sceneEl = fresh;
          // Enough time for the fresh scene's asset fetches (a real GLB over
          // the network) + first renders.
          await new Promise(function (r) {
            setTimeout(r, 8000);
          });
          if (!sceneEl.renderer || !sceneEl.camera) continue;
        }
        sceneEl.renderer.render(sceneEl.object3D, sceneEl.camera);
        var gl2 = sceneEl.canvas;
        if (!gl2 || gl2.width === 0 || gl2.height === 0) continue;
        overlay.width = gl2.width;
        overlay.height = gl2.height;
        overlay.getContext("2d").drawImage(gl2, 0, 0);
        materialized++;
        try {
          var od = overlay.getContext("2d").getImageData(0, 0, overlay.width, overlay.height).data;
          var alphaN = 0;
          var orangeN = 0;
          for (var oi = 3; oi < od.length; oi += 16) {
            if (od[oi] > 0) alphaN++;
            if (od[oi - 3] > 150 && od[oi - 2] > 60 && od[oi - 2] < 200 && od[oi - 1] < 110 && od[oi - 3] > od[oi - 2] + 40) orangeN++;
          }
          glSample = [alphaN, orangeN];
        } catch (e) {}
      } catch (e) {}
    }
  } catch(e){}
  // Hooks like echarts re-init dispose the canvas synchronously; let layout
  // settle a frame before measuring so sizes reflect the repainted state.
  // This also lets render loops refill their drawing buffers after the
  // resize above — drawImage on a just-resized WebGL canvas would read the
  // cleared buffer.
  try { await nextFrame(); } catch(e){}
  if (resized === null && factor > 1 && typeof window.__vivResize === "function") resized = canvasSizes();
  var webgl = false, webgl2 = false;
  try {
    var t = document.createElement("canvas");
    webgl = !!t.getContext("webgl");
    var t2 = document.createElement("canvas");
    webgl2 = !!t2.getContext("webgl2");
  } catch(e){}
  return {
    url: String(location.href),
    ready: window.__vivReady === true,
    fixture: typeof window.__vivFixture === "string" ? window.__vivFixture : null,
    webgl: webgl, webgl2: webgl2,
    webgpu: typeof navigator !== "undefined" && "gpu" in navigator,
    canvasCount: document.querySelectorAll("canvas").length, canvases: canvasSizes(),
    iframeCount: document.querySelectorAll("iframe").length,
    dpr: typeof window.devicePixelRatio === "number" ? window.devicePixelRatio : 1,
    resized: resized,
    materialized: materialized,
    sceneDiag: sceneDiag
  };
})(${JSON.stringify(factor)})`;
}

/** Best-effort capability + HiDPI pass over every frame before `page.pdf()`. */
export async function prepareForPrint(
  page: {
    frames: () => Array<{ url?: () => string; evaluate: (script: string) => Promise<unknown> }>;
  },
  options: { canvasScale?: number; settleMs?: number } = {}
): Promise<FrameRenderCapability[]> {
  const factor = options.settleMs !== undefined && options.canvasScale === undefined ? 1 : (options.canvasScale ?? 1);
  const scale = Number.isFinite(factor) && factor > 1 ? factor : 1;
  const script = buildFrameProbeScript(scale);
  const out: FrameRenderCapability[] = [];
  for (const frame of page.frames()) {
    try {
      out.push((await frame.evaluate(script)) as FrameRenderCapability);
    } catch (err) {
      // Cross-origin embeds that refuse evaluation still print as pixels.
      log.trace("frame probe failed", frame.url?.() ?? "(frame)", err instanceof Error ? err.message : String(err));
      continue;
    }
  }
  if (scale > 1) {
    await new Promise((resolve) => setTimeout(resolve, options.settleMs ?? 500));
  }
  return out;
}

/** One-line summary for logs: capabilities per frame that owns content. */
export function summarizeCapabilities(caps: FrameRenderCapability[]): string {
  return caps
    .filter((c) => c.canvasCount > 0 || (c.iframeCount ?? 0) > 0 || c.fixture !== null)
    .map(
      (c) =>
        `${c.fixture ?? c.url} canvases=[${c.canvases}] iframes=${c.iframeCount} ` +
        `webgl=${String(c.webgl)}/2=${String(c.webgl2)} webgpu=${String(c.webgpu)}` +
        (c.resized !== null ? ` resized=[${c.resized}]` : "") +
        (c.materialized ? ` materialized=${c.materialized} ${c.sceneDiag ?? ""}` : "")
    )
    .join(" | ");
}

/** Default per-iframe warm-up hold after scrolling it into the viewport (ms). */
const DEFAULT_IFRAME_WARMUP_MS = 1500;
/** Default total budget for re-capturing a blank iframe before fallback (ms). */
const DEFAULT_IFRAME_BLANK_TIMEOUT_MS = 10000;
/** Pause between blank-detection re-captures (ms). */
const IFRAME_RETRY_PAUSE_MS = 750;
/** A capture whose sampled pixel stddev is below this counts as unpainted. */
const BLANK_STDDEV_THRESHOLD = 2.0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Decode a captured PNG inside the frame that owns the iframe and compute
 * pixel brightness statistics. `data:` URLs keep the canvas readable, so no
 * native PNG decoding is needed; the stride sampling keeps large captures
 * cheap (brightness approximated as Rec. 709 luma).
 */
async function captureStats(frame: Frame, base64: string): Promise<{ mean: number; stddev: number }> {
  return frame.evaluate(async (data: string) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("canvas 2d context unavailable");
    context.drawImage(image, 0, 0);
    const { data: pixels } = context.getImageData(0, 0, canvas.width, canvas.height);
    let count = 0;
    let sum = 0;
    let sumSquares = 0;
    for (let i = 0; i < pixels.length; i += 64) {
      const luma = 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
      sum += luma;
      sumSquares += luma * luma;
      count++;
    }
    const mean = sum / count;
    const stddev = Math.sqrt(Math.max(0, sumSquares / count - mean * mean));
    return { mean, stddev };
  }, base64);
}

/**
 * Opt-in (`window.__vivRasterizeIframes = true` in the page): cross-origin
 * WebGL embeds (google maps / street view) render into a worker-backed canvas
 * whose backing store reads back black in the main frame. Vivliostyle's
 * paginated copy therefore prints a black/empty frame, while the browser
 * composites the panorama correctly on screen. Snapshot the composited
 * region with a screenshot and swap in an image at the same CSS size before
 * printing. The capture scale follows --pixel-ratio, so the print carries
 * the same extra resolution as HiDPI canvas redraws.
 *
 * Before capturing, each iframe is scrolled into the viewport and held
 * (`iframeWarmupMs`): the paginated layout parks embeds far off-viewport and
 * Google's pano renderer fetches tiles only while it considers itself
 * visible, so an un-warmed capture races a blank shell. A capture that still
 * samples as near-uniform is re-taken until it shows content or
 * `iframeBlankTimeoutMs` elapses (blank = sampled stddev below threshold —
 * real map/pano tiles, consent walls and UI chrome all exceed it).
 */
async function rasterizeIframesForPrint(
  page: Page,
  scale: number,
  options: { warmupMs?: number; blankTimeoutMs?: number } = {}
): Promise<void> {
  const warmupMs = options.warmupMs ?? DEFAULT_IFRAME_WARMUP_MS;
  const blankTimeoutMs = options.blankTimeoutMs ?? DEFAULT_IFRAME_BLANK_TIMEOUT_MS;
  // Coordinate spaces: boundingBox() is viewport-relative while the
  // captureBeyondViewport clip is document-relative — the two only agree at
  // scroll position 0. Pagination may leave the viewer scrolled elsewhere,
  // and warm-up scrolls move it again; pin it for the whole pass (the
  // printed PDF does not depend on the scroll state).
  const pinScrollTop = (): Promise<void> => page.evaluate(() => window.scrollTo(0, 0)).catch(() => undefined);
  await pinScrollTop();
  for (const frame of page.frames()) {
    let enabled = false;
    let elements: ElementHandle<Element>[] = [];
    try {
      enabled = await frame.evaluate(() => (window as { __vivRasterizeIframes?: boolean }).__vivRasterizeIframes === true);
      if (enabled) elements = await frame.$$("iframe");
    } catch {
      continue;
    }
    if (!enabled || elements.length === 0) continue;

    for (let index = 0; index < elements.length; index++) {
      try {
        // Scroll the embed into the viewport and hold so its renderer starts
        // fetching tiles: the paginated layout parks the boxes far off-screen.
        if (warmupMs > 0) {
          await elements[index].evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
          await sleep(warmupMs);
          // Back to the pinned scroll position: the hold let the embed fetch
          // and paint its tiles; capturing at scroll 0 keeps boundingBox and
          // clip in one coordinate space (mid-scroll captures alias every
          // iframe onto the currently visible region).
          await pinScrollTop();
        }
        let box = await elements[index].boundingBox();
        if (box === null || box.width < 2 || box.height < 2) continue;
        const capture = (b: { x: number; y: number; width: number; height: number }): Promise<string> =>
          page.screenshot({
            clip: { x: b.x, y: b.y, width: b.width, height: b.height, scale },
            encoding: "base64",
            captureBeyondViewport: true
          });
        const deadline = Date.now() + blankTimeoutMs;
        let image = await capture(box);
        let stats = await captureStats(frame, image);
        let attempts = 1;
        while (stats.stddev < BLANK_STDDEV_THRESHOLD && Date.now() < deadline) {
          if (warmupMs > 0) {
            // Re-show the embed: tiles may be discarded once it is scrolled
            // out of view again.
            await elements[index].evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
            await sleep(IFRAME_RETRY_PAUSE_MS);
            await pinScrollTop();
          } else {
            await sleep(IFRAME_RETRY_PAUSE_MS);
          }
          const reBox = await elements[index].boundingBox();
          if (reBox !== null) box = reBox;
          image = await capture(box);
          stats = await captureStats(frame, image);
          attempts++;
        }
        if (stats.stddev < BLANK_STDDEV_THRESHOLD) {
          log.warn(`[render] iframe ${index} still blank after ${attempts} capture(s) within ${blankTimeoutMs}ms — using last capture`);
        } else if (attempts > 1) {
          log.info(`[render] iframe ${index} painted after ${attempts} captures`);
        }
        // Replace via the element handle: looking the iframe up by index in a
        // fresh querySelectorAll would shift with every earlier replacement
        // (removing iframe 0 turns original iframe 2 into index 1), so later
        // captures landed on the wrong elements and some embeds were never
        // replaced at all.
        await elements[index].evaluate(
          (el, params: { data: string; width: number; height: number }) => {
            const img = document.createElement("img");
            img.src = `data:image/png;base64,${params.data}`;
            img.width = Math.round(params.width);
            img.height = Math.round(params.height);
            el.replaceWith(img);
          },
          { data: image, width: box.width, height: box.height }
        );
        log.info(
          `[render] rasterized iframe ${index} for print (${Math.round(box.width * scale)}x${Math.round(
            box.height * scale
          )} @ ${scale}x, stddev=${stats.stddev.toFixed(1)})`
        );
      } catch (err) {
        log.warn(`[render] iframe rasterization failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

export async function renderPdf(request: RenderPdfRequest): Promise<RenderPdfResult> {
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const executablePath = resolveBrowserExecutable(request.chromeExecutable);

  if (executablePath === null) {
    throw new Error(
      "No Chrome/Chromium found. Install one (e.g. `npx @puppeteer/browsers install chrome@stable`) or pass --executable-browser <path>."
    );
  }

  const viewerUrl = buildViewerUrl(request.viewerPageUrl, {
    src: request.documentUrl,
    bookMode: false,
    renderAllPages: true,
    ...request.viewerParams
  });
  log.trace("viewerUrl", viewerUrl);

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: chromeArgs(request.extraChromeArgs ?? []),
    acceptInsecureCerts: true
  });

  const startedAt = Date.now();
  let settle: RenderPdfResult["settle"] = null;

  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(timeoutMs);
    page.setDefaultNavigationTimeout(timeoutMs);

    // The WebGL preserve fix has to be in place before ANY frame runs its
    // scripts: the HTML-injected runtime script only covers the top document,
    // while google maps/street view embeds boot their WebGL contexts inside
    // their own cross-origin document.
    await page.evaluateOnNewDocument(buildGlPreserveScript());

    // Pagination progress has to be wired before navigation: the bridge
    // attaches the listener the moment coreViewer exists, so even documents
    // that paginate instantly report every event.
    if (request.onProgress !== undefined) {
      const registered = await registerPaginationProgress(page, createProgressLogger(request.onProgress));
      if (registered) log.trace("pagination progress bridge registered");
    }

    page.on("pageerror", (err: unknown) => log.warn(`[render] page error: ${err instanceof Error ? err.message : String(err)}`));
    // Viewer and page errors are the usual reason a render produces nothing.
    // Debug/info console messages (fetch traces from the runtime script) are
    // shown at debug level, so -d traces every page-side request.
    const debugConsole = log.getLevel() <= log.levels.DEBUG;
    page.on("console", (message) => {
      const type = message.type();
      if (type !== "error" && type !== "warn" && !(debugConsole && (type === "debug" || type === "info"))) return;
      const where = message.location();
      log[debugConsole && type !== "error" && type !== "warn" ? "trace" : "warn"](
        `[render] console.${type}: ${message.text()}${where.url === "" ? "" : ` (${where.url})`}`
      );
    });
    page.on("requestfailed", (request) => {
      log.warn(`[render] request failed: ${request.url()} (${request.failure()?.errorText ?? "unknown"})`);
    });

    // Print media has to be active *before* the document loads: the page's print
    // stylesheet is what gives JS-driven containers their size, and a chart that
    // initialises against a zero-sized box never recovers.
    await page.emulateMediaType("print");

    await page.goto(viewerUrl, { waitUntil: "domcontentloaded" });

    // The viewer's contract: coreViewer exists and has finished typesetting.
    await page.waitForFunction(() => (window as { coreViewer?: unknown }).coreViewer !== undefined);

    await page.waitForFunction(() => (window as { coreViewer?: { readyState?: string } }).coreViewer?.readyState === "complete", {
      polling: 500
    });

    if (request.waitForSettle === true) {
      // The gate image keeps the viewer's document processing pending until
      // the settle fires; only then does vivliostyle drain the deferred and
      // module scripts it queued (end-of-document execution) and dispatch
      // DOMContentLoaded. Pages that depend on those late globals flip
      // __vivReady after the gate settled, so hold print briefly for them.
      const POST_SETTLE_READY_GRACE_MS = 2000;
      const handle = await page.waitForFunction(
        // The predicate is serialized into the page context: no Node-side
        // closure variables survive (a reference throws ReferenceError and
        // leaves the poller pending forever), so the grace constant is passed
        // as an argument and the "settled but not ready" anchor lives on
        // window — every poll is a fresh evaluation.
        (graceMs: number) => {
          const win = window as {
            __vivSettle?: { done?: boolean; reason?: string; at?: number };
            __vivReady?: boolean;
            __vivSettledNotReadyAt?: number;
          };
          const settleState = win.__vivSettle;
          // Pages with mocked/measured async work set __vivReady when painted;
          // Vivliostyle re-runs document scripts in the viewer context, so both
          // live on the same window the renderer polls here.
          const readyState = win.__vivReady;
          if (readyState === true) return { reason: "ready", at: 0 };
          // An explicit not-ready beats a settled gate: quietness alone must
          // not print the pre-paint DOM (async tails emit no network signal).
          if (readyState === false) {
            if (settleState?.done === true) {
              if (win.__vivSettledNotReadyAt === undefined) win.__vivSettledNotReadyAt = Date.now();
              if (Date.now() - win.__vivSettledNotReadyAt >= graceMs) {
                return { reason: settleState.reason ?? "settled", at: settleState.at ?? 0 };
              }
            }
            return false;
          }
          return settleState?.done === true ? { reason: settleState.reason ?? "settled", at: settleState.at ?? 0 } : false;
        },
        { polling: 200, timeout: timeoutMs },
        POST_SETTLE_READY_GRACE_MS
      );
      const state = (await handle.jsonValue()) as SettleState;

      settle = { reason: state.reason, waitedMs: Date.now() - startedAt };
      log.trace("settle", settle);
    }

    // Iframes/canvas/WebGL/WebGPU rasterize as pixels in print-to-PDF: force
    // off-screen frames to paint, redraw HiDPI-aware pages at backing scale.
    try {
      const caps = await prepareForPrint(page, {
        canvasScale: request.canvasScale,
        settleMs: request.canvasSettleMs
      });
      const summary = summarizeCapabilities(caps);
      if (summary !== "") log.info(`[render] frames: ${summary}`);
      if (caps.length > 0 && caps.every((c) => !c.webgpu)) {
        log.trace("[render] WebGPU unavailable in this Chrome (best-effort software rendering)");
      }
    } catch (err) {
      log.warn(`[render] pre-print probe failed (continuing): ${err instanceof Error ? err.message : String(err)}`);
    }

    // `--no-system-fonts`: the layout is final here — every element the PDF
    // will contain has been paginated and probed. Elements whose text painted
    // with locally installed fonts are reported and fail the build before the
    // print backend runs, so no non-conforming output is written.
    if (request.noSystemFonts === true) {
      const findings = await collectSystemFontUsage(page);
      const violations = formatSystemFontViolations(findings);
      if (violations !== "") throw new Error(`--no-system-fonts: ${violations}`);
      log.info("[fonts] no system fonts used — all text rendered with webfonts");
    }

    await rasterizeIframesForPrint(page, request.canvasScale ?? 1, {
      warmupMs: request.iframeWarmupMs,
      blankTimeoutMs: request.iframeBlankTimeoutMs
    });

    const pdf = await page.pdf({
      margin: { top: 0, bottom: 0, left: 0, right: 0 },
      printBackground: true,
      preferCSSPageSize: true,
      tagged: true,
      // Chromium generates the PDF outline (bookmarks) from the h1-h6 structure.
      outline: true
    });

    const stamped = await postProcessPdf(pdf, {
      metadata: pdfMetadata(request),
      ...(request.pdfLabel === undefined ? {} : { label: request.pdfLabel }),
      ...(request.iccProfile === undefined ? {} : { iccProfile: request.iccProfile, iccProfileName: request.iccProfileName })
    });
    if (request.pdfLabel !== undefined && request.validate !== false) {
      const violations = validateLabeledPdf(stamped, request.pdfLabel);
      if (violations.length > 0) {
        throw new Error(
          `${describeLabel(request.pdfLabel)} label failed validation, refusing to write a non-conforming output:\n` +
            violations.map((violation) => `  - ${violation.check}: ${violation.detail}`).join("\n")
        );
      }
      log.info(`[pdf] built-in ${describeLabel(request.pdfLabel)} validation passed`);
    }
    mkdirSync(dirname(request.output), { recursive: true });
    writeFileSync(request.output, stamped);

    if (request.verapdf === true && request.pdfLabel !== undefined) {
      const vera = runVeraPdf(request.output, request.pdfLabel);
      if (!vera.ran) {
        throw new Error(
          `--verapdf was requested, but veraPDF could not be run: ${vera.reason}. ` +
            "Install veraPDF (https://verapdf.org/, requires Java) or drop --verapdf."
        );
      } else if (vera.passed !== true) {
        throw new Error(`verapdf reports ${describeLabel(request.pdfLabel)} violations (exit ${vera.exitCode ?? "n/a"}):\n${vera.output}`);
      } else {
        log.info(`[pdf] verapdf reports ${describeLabel(request.pdfLabel)} conformance: PASS`);
      }
    }

    const pageCount = await PDFDocument.load(stamped).then((doc) => doc.getPageCount());

    return { output: request.output, bytes: stamped.length, pageCount, settle };
  } finally {
    await browser.close();
  }
}
