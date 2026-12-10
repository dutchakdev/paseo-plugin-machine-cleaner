import { describe, expect, it } from "vitest";
import { inspectPackage } from "../scripts/check-package.mjs";

const manifest = {
  id: "machine-cleaner",
  icon: "assets/icon.png",
  media: ["assets/screenshot-overview.png"],
};

const files = [
  "package.json",
  "paseo-plugin.json",
  "OVERVIEW.md",
  "README.md",
  "LICENSE",
  "index.client.tsx",
  "index.server.ts",
  "client/screen.tsx",
  "client/scan-store.ts",
  "client/settings.tsx",
  "server/scan.ts",
  "server/clean.ts",
  "shared/cleanup.ts",
  "shared/format.ts",
  "shared/settings.ts",
  "assets/icon.png",
  "assets/screenshot-overview.png",
  "assets/screenshot-caches.png",
  "assets/screenshot-worktrees.png",
];

describe("inspectPackage", () => {
  it("accepts a complete package", () => {
    expect(
      inspectPackage({
        files,
        manifest,
        overview: "A plugin overview without install commands.",
        sourceManifest: manifest,
      }),
    ).toEqual([]);
  });

  it("reports a missing icon or media file", () => {
    const problems = inspectPackage({
      files: files.filter((file) => file !== "assets/screenshot-overview.png"),
      manifest,
      overview: "Overview.",
      sourceManifest: manifest,
    });
    expect(problems).toContain("missing assets/screenshot-overview.png, a manifest media file");
  });

  it("rejects install commands in the overview", () => {
    const problems = inspectPackage({
      files,
      manifest,
      overview: "Run npm install to set it up.",
      sourceManifest: manifest,
    });
    expect(problems).toContain("OVERVIEW.md contains an install command");
  });

  it("rejects development folders in the tarball", () => {
    const problems = inspectPackage({
      files: [...files, "design/icon.svg"],
      manifest,
      overview: "Overview.",
      sourceManifest: manifest,
    });
    expect(problems).toContain("unexpected design/icon.svg");
  });
});
