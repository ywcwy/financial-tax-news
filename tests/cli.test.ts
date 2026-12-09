import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("searches all nine sources by default and accepts one or more explicit sources via CLI", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const offlineFetch = `data:text/javascript,${encodeURIComponent(
    "globalThis.fetch = async () => new Response(null, { status: 503 });",
  )}`;

  function search(name: string, args: string[]) {
    const outputDirectory = join(directory, name);
    const result = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        offlineFetch,
        "src/cli.ts",
        "--start",
        "2026-12-02",
        "--end",
        "2026-12-08",
        "--output",
        outputDirectory,
        ...args,
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    const output = JSON.parse(
      readFileSync(join(outputDirectory, "search-results.json"), "utf8"),
    );
    assert.equal(output.status, "partial");
    return output.sources.map(({ id }: { id: string }) => id);
  }

  assert.deepEqual(search("default", []), [
    "mof-news",
    "mof-law",
    "fsc-law",
    "banking-law",
    "fsc-news",
    "sfb-news",
    "sfb-bulletin",
    "ib-news",
    "ib-announcements",
  ]);
  assert.deepEqual(search("single", ["--source", "banking-law"]), [
    "banking-law",
  ]);
  assert.deepEqual(
    search("multiple", ["--source", "ib-news", "--source", "fsc-news"]),
    ["fsc-news", "ib-news"],
  );
});

test("runs the media profile into an independent output with no government sources", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tax-radar-media-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const offlineFetch = `data:text/javascript,${encodeURIComponent(
    'globalThis.fetch = async (input) => new URL(String(input)).pathname === "/robots.txt" ? new Response("User-agent: *\\nDisallow: /search/\\n") : new Response("not requested", { status: 500 });',
  )}`;
  const outputDirectory = join(directory, "media-output");
  const result = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--import",
      offlineFetch,
      "src/cli.ts",
      "--profile",
      "media",
      "--start",
      "2026-12-02",
      "--end",
      "2026-12-08",
      "--output",
      outputDirectory,
    ],
    { encoding: "utf8", timeout: 15_000 },
  );

  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  const output = JSON.parse(
    readFileSync(join(outputDirectory, "search-results.json"), "utf8"),
  );
  assert.deepEqual(
    output.sources.map(({ id }: { id: string }) => id),
    ["udn-news"],
  );
  assert.equal(output.items.length, 0);
  assert.equal("announcements" in output, false);
  assert.match(output.followUps[0].detail, /robots\.txt/);
});
