// test/fonts.test.ts

// Copyright (c) 2026 Christian Mahnke
// Licensed under the MIT License.

/**
 * Coverage for the system-font detection in src/render/fonts.ts that needs no
 * Chrome: the tree walk and selector building over CDP DOM shapes, the
 * deduplication of paginated clones, the violation report and the CDP
 * collection against a scripted fake session. A real-Chrome probe of the
 * collector lives in pdf-render.test.ts.
 */

import { describe, it, expect } from "vitest";
import {
  buildShortSelector,
  collectSystemFontUsage,
  collectTextBearingElements,
  dedupeFindings,
  describeSystemFontFinding,
  elementSelectorPart,
  formatSystemFontViolations,
  type CdpDomNode,
  type CdpElementInfo,
  type CdpPlatformFont,
  type SystemFontFinding
} from "../src/render/fonts.js";

// ---------------------------------------------------------------------------
// CDP tree fixtures
// ---------------------------------------------------------------------------

type NodeSpec = {
  /** Element tag (upper-cased like CDP reports it); omit for a text node. */
  tag?: string;
  id?: string;
  class?: string;
  /** Direct text child. */
  text?: string;
  /** Nested element children. */
  children?: NodeSpec[];
  /** Children of a shadow root attached to this element. */
  shadow?: NodeSpec[];
  /** Same-process iframe document under this element. */
  doc?: NodeSpec;
};

let nextNodeId = 1;

/** Builds a tree with ids assigned parent-first, starting at 1. */
function buildTree(spec: NodeSpec): CdpDomNode {
  nextNodeId = 1;
  return build(spec);
}

function build(spec: NodeSpec): CdpDomNode {
  if (spec.tag === undefined) return { nodeId: nextNodeId++, nodeType: 3, nodeName: "#text", nodeValue: spec.text ?? "" };

  const attributes: string[] = [];
  if (spec.id !== undefined) attributes.push("id", spec.id);
  if (spec.class !== undefined) attributes.push("class", spec.class);

  const node: CdpDomNode = { nodeId: nextNodeId++, nodeType: 1, nodeName: spec.tag.toUpperCase(), attributes };
  const children: CdpDomNode[] = [];
  if (spec.text !== undefined) children.push(build({ text: spec.text }));
  for (const child of spec.children ?? []) children.push(build(child));
  node.children = children;

  if (spec.shadow !== undefined) {
    node.shadowRoots = [{ nodeId: nextNodeId++, nodeType: 11, nodeName: "#document-fragment", children: spec.shadow.map(build) }];
  }
  if (spec.doc !== undefined) {
    node.contentDocument = { nodeId: nextNodeId++, nodeType: 9, nodeName: "#document", children: [build(spec.doc)] };
  }
  return node;
}

const FONT = (familyName: string, glyphCount: number, isCustomFont: boolean): CdpPlatformFont => ({ familyName, glyphCount, isCustomFont });

// ---------------------------------------------------------------------------
// Tree walk + selectors
// ---------------------------------------------------------------------------

describe("collectTextBearingElements", () => {
  it("finds elements with direct text and skips textless or whitespace-only ones", () => {
    const root = buildTree({
      tag: "html",
      children: [
        {
          tag: "body",
          class: "article",
          children: [
            { tag: "p", class: "lead", text: "Hello world" },
            { tag: "p", text: "   \n\t " },
            { tag: "div", children: [{ tag: "span" }] }
          ]
        }
      ]
    });

    const elements = collectTextBearingElements(root, "http://x/doc.html");
    expect(elements.map((element) => element.selector)).toEqual(["body.article > p.lead"]);
    expect(elements[0].text).toBe("Hello world");
    expect(elements[0].frameUrl).toBe("http://x/doc.html");
  });

  it("collapses whitespace and truncates long text samples", () => {
    const root = buildTree({
      tag: "body",
      children: [{ tag: "p", text: `  a   lot  of${" x".repeat(40)}  ` }]
    });

    const element = collectTextBearingElements(root, "http://x/")[0];
    expect(element.text.startsWith("a lot of x x x")).toBe(true);
    expect(element.text.length).toBeLessThanOrEqual(61);
    expect(element.text.endsWith("…")).toBe(true);
  });

  it("walks shadow roots and same-process iframe documents", () => {
    const root = buildTree({
      tag: "body",
      children: [
        { tag: "div", id: "host", shadow: [{ tag: "p", class: "shadowed", text: "in shadow" }] },
        { tag: "iframe", doc: { tag: "p", class: "framed", text: "in iframe" } }
      ]
    });

    const selectors = collectTextBearingElements(root, "http://x/doc.html").map((element) => element.selector);
    expect(selectors).toEqual(["div#host > p.shadowed", "p.framed"]);
  });

  it("stops collecting at maxNodes", () => {
    const root = buildTree({
      tag: "body",
      children: [
        { tag: "p", text: "one" },
        { tag: "p", text: "two" },
        { tag: "p", text: "three" }
      ]
    });

    expect(collectTextBearingElements(root, "http://x/", 2)).toHaveLength(2);
  });
});

describe("elementSelectorPart / buildShortSelector", () => {
  const info = (overrides: Partial<CdpElementInfo>): CdpElementInfo => ({
    tag: "p",
    id: null,
    classes: [],
    nthOfType: 1,
    needsNthOfType: false,
    ...overrides
  });

  it("prefers the id and ignores ancestors for it", () => {
    expect(buildShortSelector(info({ id: "main" }), [info({ tag: "div" })])).toBe("p#main");
  });

  it("uses tag and classes with :nth-of-type only when a sibling shares the signature", () => {
    expect(elementSelectorPart(info({ tag: "p", classes: ["lead"], nthOfType: 2, needsNthOfType: true }))).toBe("p.lead:nth-of-type(2)");
    expect(elementSelectorPart(info({ tag: "p", classes: ["lead"], nthOfType: 2, needsNthOfType: false }))).toBe("p.lead");
    expect(elementSelectorPart(info({ tag: "p", nthOfType: 1, needsNthOfType: true }))).toBe("p:nth-of-type(1)");
  });

  it("always includes the immediate parent, then only id/class-bearing ancestors", () => {
    const ancestors = [
      info({ tag: "html" }),
      info({ tag: "body", class: "post" }),
      info({ tag: "div", id: "main" }),
      info({ tag: "section" })
    ];
    expect(buildShortSelector(info({ tag: "p", classes: ["footnote"] }), ancestors)).toBe("div#main > section > p.footnote");
  });

  it("caps the path at three segments over anonymous wrappers", () => {
    const anonymous = [info({ tag: "div" }), info({ tag: "div" }), info({ tag: "div" })];
    expect(buildShortSelector(info({ tag: "span" }), anonymous)).toBe("div > span");
  });
});

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

describe("dedupeFindings", () => {
  const finding = (overrides: Partial<SystemFontFinding> & { selector: string }): SystemFontFinding => ({
    frameUrl: "http://x/doc.html",
    selector: overrides.selector,
    fontFamily: "",
    text: "",
    fonts: [],
    ...overrides
  });

  it("merges clones of the same element from different page boxes and sums glyphs", () => {
    const merged = dedupeFindings([
      finding({ selector: "p.lead", fontFamily: "Georgia, serif", text: "Hello", fonts: [FONT("Helvetica", 40, false)] }),
      finding({ selector: "p.lead", text: "Hello", fonts: [FONT("Helvetica", 30, false), FONT("Arial", 2, false)] })
    ]);

    expect(merged).toHaveLength(1);
    expect(merged[0].fonts).toEqual([FONT("Helvetica", 70, false), FONT("Arial", 2, false)]);
    expect(merged[0].fontFamily).toBe("Georgia, serif");
  });

  it("keeps distinct selectors and sorts by painted glyphs", () => {
    const merged = dedupeFindings([
      finding({ selector: "p.small", fonts: [FONT("Helvetica", 5, false)] }),
      finding({ selector: "p.big", fonts: [FONT("Helvetica", 500, false)] })
    ]);

    expect(merged.map((entry) => entry.selector)).toEqual(["p.big", "p.small"]);
  });
});

// ---------------------------------------------------------------------------
// Report formatting
// ---------------------------------------------------------------------------

describe("formatSystemFontViolations", () => {
  it("returns an empty string when no system fonts were used", () => {
    expect(formatSystemFontViolations([])).toBe("");
  });

  it("lists selector, platform font, glyph count, font stack and text sample", () => {
    const report = formatSystemFontViolations([
      {
        frameUrl: "http://x/",
        selector: "p.lead",
        fontFamily: '"MissingFont", serif',
        text: "Hello world",
        fonts: [FONT("Times", 12, false)]
      }
    ]);
    expect(report).toContain("1 element rendered with locally installed (system) fonts:");
    expect(report).toContain("- p.lead — system font(s): Times (12 glyphs)");
    expect(report).toContain('font-family: "MissingFont", serif');
    expect(report).toContain('text: "Hello world"');
  });

  it("pluralizes and truncates at the cap", () => {
    const findings = Array.from({ length: 4 }, (_, index) => ({
      frameUrl: "http://x/",
      selector: `p.number-${index}`,
      fontFamily: "",
      text: "",
      fonts: [FONT("Helvetica", index + 1, false)]
    }));
    const report = formatSystemFontViolations(findings, 2);
    expect(report).toContain("4 elements rendered");
    expect(report).toContain("p.number-0");
    expect(report).toContain("p.number-1");
    expect(report).not.toContain("p.number-2");
    expect(report).toContain("… and 2 more");
  });
});

describe("describeSystemFontFinding", () => {
  it("omits empty font stack and text parts", () => {
    const finding: SystemFontFinding = { frameUrl: "", selector: "span.x", fontFamily: "", text: "", fonts: [FONT("Arial", 3, false)] };
    expect(describeSystemFontFinding(finding)).toBe("span.x — system font(s): Arial (3 glyphs)");
  });
});

// ---------------------------------------------------------------------------
// CDP collection against a scripted session
// ---------------------------------------------------------------------------

type SendLog = Array<{ method: string; params?: Record<string, unknown> }>;

function fakePage(responder: (method: string, params?: Record<string, unknown>) => unknown): {
  page: { createCDPSession: () => Promise<unknown> };
  sent: SendLog;
  detachCount: () => number;
} {
  const sent: SendLog = [];
  let detached = 0;
  const session = {
    send: async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
      sent.push({ method, params });
      return responder(method, params);
    },
    detach: async (): Promise<void> => {
      detached++;
    }
  };
  return {
    page: { createCDPSession: async () => session },
    sent,
    detachCount: () => detached
  };
}

describe("collectSystemFontUsage", () => {
  it("queries platform fonts for text-bearing elements only and reports system fonts", async () => {
    const tree = buildTree({
      tag: "html",
      children: [
        {
          tag: "body",
          children: [
            { tag: "p", class: "lead", text: "Hello world" },
            { tag: "p", text: "  " }
          ]
        }
      ]
    });
    // build() assigns parent-first ids: html=1, body=2, p.lead=3, p=5.
    const { page, sent, detachCount } = fakePage((method, params) => {
      if (method === "DOM.enable" || method === "CSS.enable") return undefined;
      if (method === "DOM.getDocument") return { root: { ...tree, documentURL: "http://x/doc.html" } };
      if (method === "CSS.getPlatformFontsForNode") {
        const nodeId = (params as { nodeId: number }).nodeId;
        return nodeId === 3 ? { fonts: [FONT("Helvetica", 11, false), FONT("WebFont", 5, true)] } : { fonts: [FONT("WebFont", 3, true)] };
      }
      if (method === "CSS.getComputedStyleForNode") return { computedStyle: [{ name: "font-family", value: '"MissingFont", serif' }] };
      throw new Error(`unexpected method ${method}`);
    });

    const findings = await collectSystemFontUsage(page);

    expect(sent.map((call) => call.method)).toEqual([
      "DOM.enable",
      "CSS.enable",
      "DOM.getDocument",
      "CSS.getPlatformFontsForNode",
      "CSS.getComputedStyleForNode"
    ]);
    expect(sent[2].params).toEqual({ depth: -1, pierce: true });
    expect(detachCount()).toBe(1);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toEqual({
      frameUrl: "http://x/doc.html",
      selector: "body > p.lead",
      text: "Hello world",
      fontFamily: '"MissingFont", serif',
      fonts: [FONT("Helvetica", 11, false)]
    });
  });

  it("keeps collecting when a single platform-font query fails", async () => {
    const tree = buildTree({
      tag: "html",
      children: [
        {
          tag: "body",
          children: [
            { tag: "p", class: "a", text: "first" },
            { tag: "p", class: "b", text: "second" }
          ]
        }
      ]
    });
    // build() ids: html=1, body=2, p.a=3, p.b=5.
    const { page } = fakePage((method, params) => {
      if (method === "DOM.enable" || method === "CSS.enable") return undefined;
      if (method === "DOM.getDocument") return { root: tree };
      if (method === "CSS.getPlatformFontsForNode") {
        const nodeId = (params as { nodeId: number }).nodeId;
        if (nodeId === 3) throw new Error("stale node");
        return { fonts: [FONT("Helvetica", 4, false)] };
      }
      if (method === "CSS.getComputedStyleForNode") return { computedStyle: [] };
      throw new Error(`unexpected method ${method}`);
    });

    const findings = await collectSystemFontUsage(page);
    expect(findings.map((finding) => finding.selector)).toEqual(["body > p.b"]);
  });

  it("returns an empty result when the session fails and still detaches", async () => {
    const { page, detachCount } = fakePage(() => {
      throw new Error("session blew up");
    });

    const findings = await collectSystemFontUsage(page);
    expect(findings).toEqual([]);
    expect(detachCount()).toBe(1);
  });
});
