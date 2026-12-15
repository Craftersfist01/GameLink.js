import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserPlatformAdapter } from "../src/platform/BrowserPlatformAdapter";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createBrowserPlatformAdapter", () => {
  it("creates a browser adapter with native clock and secure randomness", () => {
    vi.stubGlobal("window", {});
    const adapter = createBrowserPlatformAdapter({ storage: false });

    expect(adapter.id).toBe("browser");
    expect(adapter.runtime).toBe("browser");
    expect(adapter.capabilities.runtime).toBe("browser");
    expect(adapter.clock.now()).toEqual(expect.any(Number));
    expect(adapter.random.bytes(24)).toHaveLength(24);
    expect(adapter.storage).toBeUndefined();
  });

  it("exposes Web Crypto digest when SubtleCrypto is available", async () => {
    vi.stubGlobal("window", {});
    const adapter = createBrowserPlatformAdapter({ storage: false });

    if (!adapter.crypto) return;
    const digest = await adapter.crypto.digest(new TextEncoder().encode("gamelink"));
    expect(digest).toBeInstanceOf(Uint8Array);
    expect(digest).toHaveLength(32);
  });

  it("rejects use outside browser and worker runtimes", () => {
    vi.stubGlobal("window", undefined);
    expect(() => createBrowserPlatformAdapter({ storage: false })).toThrow(
      "createBrowserPlatformAdapter() can only run in a browser or worker runtime."
    );
  });

  it("provides the collection database factory when IndexedDB is available", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("indexedDB", {});

    const adapter = createBrowserPlatformAdapter({ storage: false });

    expect(adapter.createDatabaseAdapter).toEqual(expect.any(Function));
    expect(adapter.storage).toBeUndefined();
  });

  it("can disable the collection database factory independently", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("indexedDB", {});

    const adapter = createBrowserPlatformAdapter({ database: false, storage: false });

    expect(adapter.createDatabaseAdapter).toBeUndefined();
  });

  it("supports timeout cancellation through the platform clock", async () => {
    vi.stubGlobal("window", {});
    const adapter = createBrowserPlatformAdapter({ storage: false });
    const callback = vi.fn();
    const handle = adapter.clock.setTimeout(callback, 0);
    adapter.clock.clearTimeout(handle);
    await new Promise(resolve => globalThis.setTimeout(resolve, 5));
    expect(callback).not.toHaveBeenCalled();
  });
});
