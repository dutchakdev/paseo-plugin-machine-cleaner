import { describe, expect, it } from "vitest";
import {
  checkChangelog,
  distTag,
  nextVersion,
  parseChangelog,
  planRelease,
  releaseChangelog,
} from "../scripts/release.mjs";

const changelog = `# Changelog

## Unreleased

### Added

- A new feature.

## 1.0.0 - 2026-12-10

### Added

- First release.
`;

describe("parseChangelog", () => {
  it("reads Unreleased and dated sections", () => {
    const sections = parseChangelog(changelog);
    expect(sections.map((section) => section.version)).toEqual([null, "1.0.0"]);
    expect(sections[1]?.date).toBe("2026-12-10");
  });

  it("rejects a heading that is not a version", () => {
    expect(() => parseChangelog("## nope\n")).toThrow(/neither Unreleased nor a version/);
  });
});

describe("checkChangelog", () => {
  it("accepts a changelog that covers the package version", () => {
    expect(() => checkChangelog(changelog, "1.0.0")).not.toThrow();
  });

  it("rejects a missing package version section", () => {
    expect(() => checkChangelog(changelog, "2.0.0")).toThrow(/no section for package version/);
  });
});

describe("releaseChangelog", () => {
  it("dates the Unreleased section", () => {
    const released = releaseChangelog(changelog, "1.1.0", "2026-12-11");
    expect(released).toContain("## 1.1.0 - 2026-12-11");
    expect(released).toContain("## 1.0.0 - 2026-12-10");
    expect(() => checkChangelog(released, "1.1.0")).not.toThrow();
  });
});

describe("versions", () => {
  it("bumps semver and marks prereleases", () => {
    expect(nextVersion("1.0.0", "minor")).toBe("1.1.0");
    expect(nextVersion("1.0.0", "patch")).toBe("1.0.1");
    expect(nextVersion("1.0.0", "1.2.0-beta.1")).toBe("1.2.0-beta.1");
    expect(distTag("1.2.0-beta.1")).toBe("next");
    expect(distTag("1.2.0")).toBe("latest");
  });

  it("rejects a version that is not newer", () => {
    expect(() => nextVersion("1.0.0", "1.0.0")).toThrow(/not newer/);
  });
});

describe("planRelease", () => {
  it("publishes a new version", () => {
    expect(
      planRelease({
        tag: "v1.0.0",
        packageVersion: "1.0.0",
        changelog,
        published: [],
      }),
    ).toEqual({ version: "1.0.0", distTag: "latest", publish: true });
  });

  it("only finishes the GitHub release when npm already has the version", () => {
    expect(
      planRelease({
        tag: "v1.0.0",
        packageVersion: "1.0.0",
        changelog,
        published: ["1.0.0"],
      }).publish,
    ).toBe(false);
  });

  it("rejects a tag that does not match package.json", () => {
    expect(() =>
      planRelease({ tag: "v1.1.0", packageVersion: "1.0.0", changelog, published: [] }),
    ).toThrow(/does not match/);
  });
});
