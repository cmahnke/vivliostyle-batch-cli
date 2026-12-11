// src/render/fonts.ts

// Copyright (c) 2026 Christian Mahnke
// Licensed under the MIT License.

/**
 * Detection of locally installed (system) fonts in the rendered layout.
 *
 * The authoritative source is Chrome DevTools Protocol's
 * `CSS.getPlatformFontsForNode` — the same data DevTools' "Rendered fonts"
 * panel shows: for every node it reports which platform fonts painted the
 * glyphs, with `isCustomFont` distinguishing downloaded webfonts (`true`)
 * from locally resolved ones (`false`). A webfont that silently failed to
 * load shows up exactly here: its glyphs paint with the fallback system
 * font.
 *
 * The tree is read with `DOM.getDocument({ depth: -1, pierce: true })` so
 * the walk reaches whatever the Vivliostyle viewer produced, including
 * nested structures. Content the viewer left in the (hidden) source tree
 * paints zero glyphs and filters itself out. Only elements with direct
 * text are queried, which keeps the per-node round-trips bounded; findings
 * are deduped by selector because the viewer clones content per page box —
 * strict uniqueness is impossible in a paginated tree, so "short" wins.
 *
 * Cross-origin (OOPIF) embed frames are separate CDP targets; a page-level
 * session cannot reach their fonts. That matches the pre-print frame probe,
 * which also skips frames that refuse evaluation.
 */

import log from "loglevel";

/**
 * Structural subset of a CDP `DOM.Node`, kept loose so tests can feed plain
 * objects and protocol evolution does not break the walk.
 */
export type CdpDomNode = {
  nodeId: number;
  nodeType?: number;
  nodeName?: string;
  nodeValue?: string;
  attributes?: string[];
  children?: CdpDomNode[];
  shadowRoots?: CdpDomNode[];
  contentDocument?: CdpDomNode;
  documentURL?: string;
};

/** Structural subset of CDP `CSS.PlatformFontUsage`. */
export type CdpPlatformFont = {
  familyName: string;
  postScriptName?: string;
  isCustomFont: boolean;
  glyphCount: number;
};

/** One element whose text painted with locally installed fonts. */
export type SystemFontFinding = {
  /** URL of the document the element was found in. */
  frameUrl: string;
  /** Short, best-effort unique selector for the element. */
  selector: string;
  /** The element's computed font-family (the stack that fell back). */
  fontFamily: string;
  /** Sample of the rendered text. */
  text: string;
  /** The locally resolved fonts that painted the element's glyphs. */
  fonts: CdpPlatformFont[];
};

const ELEMENT_NODE_TYPE = 1;
const TEXT_NODE_TYPE = 3;
/** Elements with direct text beyond this count are left unprobed. */
const DEFAULT_MAX_NODES = 4000;
/** Platform-font queries run in batches of this size. */
const FONT_QUERY_BATCH = 16;
/** Length cap for the text sample in a report line. */
const TEXT_SAMPLE_LIMIT = 60;
/** Segments (element + ancestors) a short selector may have. */
const SELECTOR_MAX_SEGMENTS = 3;
/** Findings listed in the violation message before "and N more". */
const REPORT_CAP = 50;

// ---------------------------------------------------------------------------
// Selector building (Node-side over the CDP tree — no page evaluation)
// ---------------------------------------------------------------------------

/** Minimal facts needed to name an element in a selector. */
export type CdpElementInfo = {
  tag: string;
  id: string | null;
  classes: string[];
  /** 1-based position among same-tag element siblings (`:nth-of-type`). */
  nthOfType: number;
  /** Whether a same-tag sibling shares the id/class signature. */
  needsNthOfType: boolean;
};

/** Parses a CDP node's flat attribute array (`["class", "x", "id", "y"]`). */
export function parseNodeAttributes(attributes: string[] | undefined): Record<string, string> {
  const parsed: Record<string, string> = {};
  if (attributes === undefined) return parsed;
  for (let i = 0; i + 1 < attributes.length; i += 2) {
    parsed[attributes[i]] = attributes[i + 1];
  }
  return parsed;
}

function elementInfoOf(node: CdpDomNode, nthOfType: number, needsNthOfType: boolean): CdpElementInfo {
  const attributes = parseNodeAttributes(node.attributes);
  return {
    tag: (node.nodeName ?? "").toLowerCase(),
    id: attributes.id === undefined || attributes.id === "" ? null : attributes.id,
    classes: (attributes.class ?? "").trim().split(/\s+/).filter(Boolean),
    nthOfType,
    needsNthOfType
  };
}

/** Tag + id + class — the signature that decides whether nth is needed. */
function elementSignature(node: CdpDomNode): string {
  const attributes = parseNodeAttributes(node.attributes);
  return `${node.nodeName ?? ""}#${attributes.id ?? ""}.${attributes.class ?? ""}`;
}

/** The selector part for one element: `tag#id`, `tag.class:nth-of-type(n)`. */
export function elementSelectorPart(info: CdpElementInfo): string {
  if (info.id !== null) return `${info.tag}#${info.id}`;
  const classes = info.classes.slice(0, 2).join(".");
  const base = classes === "" ? info.tag : `${info.tag}.${classes}`;
  return info.needsNthOfType ? `${base}:nth-of-type(${info.nthOfType})` : base;
}

/**
 * Short, best-effort unique selector: the element's own part, prefixed with
 * the immediate parent (always) and further ancestors only while they carry
 * an id or class (stopping at the first one with an id). Bare wrappers like
 * `html` stay out, and paths stay short even deep inside the viewer's
 * paginated tree.
 */
export function buildShortSelector(info: CdpElementInfo, ancestors: CdpElementInfo[]): string {
  if (info.id !== null) return elementSelectorPart(info);
  const parts = [elementSelectorPart(info)];
  for (let i = ancestors.length - 1; i >= 0 && parts.length < SELECTOR_MAX_SEGMENTS; i--) {
    const ancestor = ancestors[i];
    const isParent = i === ancestors.length - 1;
    if (!isParent && ancestor.id === null && ancestor.classes.length === 0) continue;
    parts.unshift(elementSelectorPart(ancestor));
    if (ancestor.id !== null) break;
  }
  return parts.join(" > ");
}

// ---------------------------------------------------------------------------
// Tree walk (pure — fed by DOM.getDocument output or test fixtures)
// ---------------------------------------------------------------------------

/** An element with rendered text, ready for the platform-font query. */
export type TextBearingElement = {
  nodeId: number;
  selector: string;
  text: string;
  frameUrl: string;
};

function isElementNode(node: CdpDomNode): boolean {
  return node.nodeType === ELEMENT_NODE_TYPE;
}

function isRenderedText(node: CdpDomNode): boolean {
  return node.nodeType === TEXT_NODE_TYPE && typeof node.nodeValue === "string" && node.nodeValue.trim() !== "";
}

function sampleText(node: CdpDomNode): string {
  const raw = (node.children ?? []).find(isRenderedText)?.nodeValue ?? "";
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return collapsed.length > TEXT_SAMPLE_LIMIT ? `${collapsed.slice(0, TEXT_SAMPLE_LIMIT)}…` : collapsed;
}

function hasDirectText(node: CdpDomNode): boolean {
  return (node.children ?? []).some(isRenderedText);
}

/**
 * Collects the elements that own rendered text, walking children, shadow
 * roots and same-process iframe documents. Textless and whitespace-only
 * elements are skipped.
 */
export function collectTextBearingElements(root: CdpDomNode, frameUrl: string, maxNodes = DEFAULT_MAX_NODES): TextBearingElement[] {
  const out: TextBearingElement[] = [];

  const visitElements = (nodes: CdpDomNode[], ancestors: CdpElementInfo[]): void => {
    if (out.length >= maxNodes) return;
    const elements = nodes.filter(isElementNode);
    // `:nth-of-type` only earns its place when a same-tag sibling carries the
    // same id/class signature — `p.lead` is already unique among `p` siblings.
    const signatureCounts = new Map<string, number>();
    for (const element of elements) {
      const signature = elementSignature(element);
      signatureCounts.set(signature, (signatureCounts.get(signature) ?? 0) + 1);
    }
    const tagSeen = new Map<string, number>();
    const signatureSeen = new Map<string, number>();
    for (const element of elements) {
      if (out.length >= maxNodes) return;
      const tag = element.nodeName ?? "";
      const signature = elementSignature(element);
      const nthOfType = (tagSeen.get(tag) ?? 0) + 1;
      tagSeen.set(tag, nthOfType);
      const nthOfSignature = (signatureSeen.get(signature) ?? 0) + 1;
      signatureSeen.set(signature, nthOfSignature);
      const info = elementInfoOf(element, nthOfType, (signatureCounts.get(signature) ?? 1) > 1);
      const childAncestors = [...ancestors, info];
      if (hasDirectText(element)) {
        out.push({ nodeId: element.nodeId, selector: buildShortSelector(info, ancestors), text: sampleText(element), frameUrl });
      }
      visitChildren(element.children ?? [], childAncestors);
      for (const shadowRoot of element.shadowRoots ?? []) visitChildren(shadowRoot.children ?? [], childAncestors);
      if (element.contentDocument !== undefined) visitChildren(element.contentDocument.children ?? [], []);
    }
  };

  const visitChildren = (nodes: CdpDomNode[], ancestors: CdpElementInfo[]): void => {
    if (nodes.length > 0) visitElements(nodes, ancestors);
  };

  visitChildren(root.children ?? [], []);
  return out;
}

// ---------------------------------------------------------------------------
// Deduplication + formatting (pure)
// ---------------------------------------------------------------------------

function totalGlyphs(finding: SystemFontFinding): number {
  return finding.fonts.reduce((sum, font) => sum + font.glyphCount, 0);
}

/**
 * Merges findings that share frame and selector — the viewer clones content
 * per page box, so one source element commonly reports once per page. Glyph
 * counts are summed per font family, sorted by painted glyphs (most first).
 */
export function dedupeFindings(findings: SystemFontFinding[]): SystemFontFinding[] {
  const byKey = new Map<string, SystemFontFinding>();

  for (const finding of findings) {
    const key = `${finding.frameUrl}|${finding.selector}`;
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, { ...finding, fonts: finding.fonts.map((font) => ({ ...font })) });
      continue;
    }
    const merged = new Map<string, CdpPlatformFont>();
    for (const font of [...existing.fonts, ...finding.fonts]) {
      const hit = merged.get(font.familyName);
      if (hit === undefined) merged.set(font.familyName, { ...font });
      else hit.glyphCount += font.glyphCount;
    }
    existing.fonts = [...merged.values()];
    if (existing.fontFamily === "") existing.fontFamily = finding.fontFamily;
    if (existing.text === "") existing.text = finding.text;
  }

  return [...byKey.values()].sort(
    (a, b) =>
      totalGlyphs(b) - totalGlyphs(a) ||
      (a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0) ||
      a.frameUrl.localeCompare(b.frameUrl)
  );
}

/** One-line description of a finding (without any log prefix). */
export function describeSystemFontFinding(finding: SystemFontFinding): string {
  const fonts = finding.fonts.map((font) => `${font.familyName} (${font.glyphCount} glyphs)`).join(", ");
  const stack = finding.fontFamily === "" ? "" : ` — font-family: ${finding.fontFamily}`;
  const text = finding.text === "" ? "" : ` — text: "${finding.text}"`;
  return `${finding.selector} — system font(s): ${fonts}${stack}${text}`;
}

/**
 * The full violation report: empty string when no system fonts were used,
 * otherwise a headline plus one line per finding (capped).
 */
export function formatSystemFontViolations(findings: SystemFontFinding[], cap = REPORT_CAP): string {
  if (findings.length === 0) return "";
  const count = findings.length;
  const head = `${count} ${count === 1 ? "element" : "elements"} rendered with locally installed (system) fonts:`;
  const lines = findings.slice(0, cap).map((finding) => `  - ${describeSystemFontFinding(finding)}`);
  const more = count > cap ? [`  … and ${count - cap} more`] : [];
  return [head, ...lines, ...more].join("\n");
}

// ---------------------------------------------------------------------------
// CDP collection
// ---------------------------------------------------------------------------

/** Minimal page surface the collector needs (a real puppeteer Page has it). */
export type FontProbePage = {
  createCDPSession: () => Promise<unknown>;
};

type CdpSessionLike = {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  detach: () => Promise<void>;
};

async function computedFontFamily(session: CdpSessionLike, nodeId: number): Promise<string> {
  try {
    const response = (await session.send("CSS.getComputedStyleForNode", { nodeId })) as {
      computedStyle?: Array<{ name: string; value: string }>;
    };
    return response.computedStyle?.find((entry) => entry.name === "font-family")?.value ?? "";
  } catch (err) {
    log.trace("computed font-family unavailable", { nodeId, error: err instanceof Error ? err.message : String(err) });
    return "";
  }
}

/**
 * Walks the rendered layout of the page and reports every element whose text
 * painted with locally installed fonts. Best-effort: any CDP failure downgrades
 * to an empty result (trace-logged) instead of failing the render.
 */
export async function collectSystemFontUsage(page: FontProbePage, options: { maxNodes?: number } = {}): Promise<SystemFontFinding[]> {
  let session: CdpSessionLike | undefined;
  try {
    session = (await page.createCDPSession()) as CdpSessionLike;
    const cdp = session;
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const response = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as { root: CdpDomNode };
    const frameUrl = response.root.documentURL ?? "";

    const elements = collectTextBearingElements(response.root, frameUrl, options.maxNodes ?? DEFAULT_MAX_NODES);
    log.trace("system font detection: text-bearing elements", { count: elements.length, frameUrl });

    const findings: SystemFontFinding[] = [];
    for (let i = 0; i < elements.length; i += FONT_QUERY_BATCH) {
      const batch = await Promise.all(
        elements.slice(i, i + FONT_QUERY_BATCH).map(async (element): Promise<SystemFontFinding | null> => {
          try {
            const { fonts } = (await cdp.send("CSS.getPlatformFontsForNode", { nodeId: element.nodeId })) as { fonts?: CdpPlatformFont[] };
            // `isCustomFont === false` is the system-font signal; zero glyphs
            // means the element's text never painted (hidden source copies).
            const systemFonts = (fonts ?? []).filter((font) => font.isCustomFont === false && font.glyphCount > 0);
            if (systemFonts.length === 0) return null;
            return {
              frameUrl: element.frameUrl,
              selector: element.selector,
              text: element.text,
              fontFamily: await computedFontFamily(cdp, element.nodeId),
              fonts: systemFonts
            };
          } catch (err) {
            log.trace("platform font query failed", {
              selector: element.selector,
              error: err instanceof Error ? err.message : String(err)
            });
            return null;
          }
        })
      );
      for (const finding of batch) {
        if (finding !== null) findings.push(finding);
      }
    }

    return dedupeFindings(findings);
  } catch (err) {
    log.trace("system font detection failed", err instanceof Error ? err.message : String(err));
    return [];
  } finally {
    try {
      await session?.detach();
    } catch {
      // Detaching a session that already went away is fine.
    }
  }
}
