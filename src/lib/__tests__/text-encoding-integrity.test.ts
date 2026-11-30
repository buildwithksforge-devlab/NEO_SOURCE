import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
const textExtensions = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".css",
  ".html",
  ".json",
  ".md",
]);

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const location = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(location);
    return textExtensions.has(extname(entry.name)) ? [location] : [];
  });
}

describe("source text encoding", () => {
  it("contains no recognised UTF-8 mojibake or replacement characters", () => {
    const suspicious = /[\u00c3\u00c2\u00e2\u00f0\ufffd]/u;
    const offenders = sourceFiles(sourceRoot)
      .filter((file) => suspicious.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(sourceRoot.length + 1));

    expect(offenders).toEqual([]);
  }, 120_000);
});