import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const root = new URL("../", import.meta.url);

test("ESM and CommonJS consumers can import the published package entry", async () => {
  const esm = await import("@gamelink-js/core");
  const cjs = require("@gamelink-js/core");
  for (const api of [esm, cjs]) {
    assert.equal(typeof api.GameLink, "function");
    assert.equal(typeof api.Database, "function");
    assert.equal(typeof api.Room, "function");
    assert.equal(typeof api.ReplicaStabilityClient, "function");
    assert.equal(typeof api.SignedKeyManifestClient, "function");
    assert.equal(typeof api.PersistentMeshCrdtSync, "function");
  }
});

test("plain-script IIFE exposes the same browser API on the global object", async () => {
  const source = await readFile(new URL("../dist/gamelink.global.js", import.meta.url), "utf8");
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    AbortController
  };
  vm.runInNewContext(source, sandbox, { timeout: 5000 });
  assert.equal(typeof sandbox.GameLink.GameLink, "function");
  assert.equal(typeof sandbox.GameLink.Database, "function");
  assert.equal(typeof sandbox.GameLink.ReplicaStabilityClient, "function");
  assert.equal(typeof sandbox.GameLink.SignedKeyManifestClient, "function");
});

test("npm package contains all advertised runtime and type entry files", () => {
  const output = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: new URL("../", import.meta.url),
    encoding: "utf8"
  });
  // npm may print prepare/build lifecycle output before the JSON pack report.
  const jsonLine = output.lastIndexOf("\n[");
  const jsonStart = jsonLine >= 0 ? jsonLine + 1 : output.indexOf("[");
  assert.notEqual(jsonStart, -1, "npm pack did not return its JSON report");
  const result = JSON.parse(output.slice(jsonStart).trim())[0];
  const files = new Set(result.files.map(file => file.path));
  for (const path of ["dist/gamelink.js", "dist/gamelink.cjs", "dist/gamelink.global.js", "dist/gamelink.d.ts"]) {
    assert.ok(files.has(path), `npm package is missing ${path}`);
  }
  assert.ok(result.size > 0);
});

test("plain HTML example resolves the locally installed package bundle", async () => {
  const html = await readFile(new URL("../examples/html/index.html", import.meta.url), "utf8");
  assert.match(html, /src="\.\/node_modules\/@gamelink-js\/core\/dist\/gamelink\.global\.js"/);
  const installedBundle = await readFile(
    new URL("../examples/html/node_modules/@gamelink-js/core/dist/gamelink.global.js", import.meta.url),
    "utf8"
  );
  assert.match(installedBundle, /GameLink/);
});

test("package browser and CDN metadata point to built files", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(packageJson.browser, "./dist/gamelink.js");
  assert.equal(packageJson.unpkg, "./dist/gamelink.global.js");
  assert.equal(packageJson.jsdelivr, "./dist/gamelink.global.js");
  assert.equal(packageJson.exports["./global"], "./dist/gamelink.global.js");
});
