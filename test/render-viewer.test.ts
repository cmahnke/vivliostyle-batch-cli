// test/render-viewer.test.ts

// Copyright (c) 2026 Christian Mahnke
// Licensed under the MIT License.

/**
 * Coverage for the viewer lookup in src/render/viewer.ts: the installed
 * viewer resolves to its lib directory and the failure names the fix in its
 * message (file system access intercepted for the error path).
 */

import { describe, it, expect, vi } from "vitest";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";

const fsState = vi.hoisted(() => ({ failExistsSync: false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) => (fsState.failExistsSync ? false : actual.existsSync(path))
  };
});

describe("resolveViewerLibDir", () => {
  it("resolves the lib directory of the installed @vivliostyle/viewer", async () => {
    const { resolveViewerLibDir } = await import("../src/render/viewer.js");
    const libDir = resolveViewerLibDir();
    expect(basename(libDir)).toBe("lib");
    expect(existsSync(join(libDir, "index.html"))).toBe(true);
  });

  it("fails with the install hint when no viewer is found", async () => {
    fsState.failExistsSync = true;
    try {
      const { resolveViewerLibDir } = await import("../src/render/viewer.js");
      expect(() => resolveViewerLibDir()).toThrow(/Could not find @vivliostyle\/viewer/);
    } finally {
      fsState.failExistsSync = false;
    }
  });
});
