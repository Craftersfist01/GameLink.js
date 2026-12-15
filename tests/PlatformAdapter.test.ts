import { describe, expect, it, vi } from "vitest";
import { assertPlatformAdapter, PlatformAdapterError, type PlatformAdapter } from "../src/core/PlatformAdapter";
import { detectCapabilities } from "../src/core/ModuleRegistry";

function makeAdapter(overrides: Partial<PlatformAdapter> = {}): PlatformAdapter {
  const capabilities = detectCapabilities({ runtime: "browser" });
  return {
    id: "test-platform",
    runtime: "browser",
    capabilities,
    clock: {
      now: () => 123,
      setTimeout: () => 1,
      clearTimeout: vi.fn()
    },
    random: { bytes: length => new Uint8Array(length) },
    ...overrides
  };
}

describe("PlatformAdapter contracts", () => {
  it("accepts a valid platform adapter", () => {
    const adapter = makeAdapter();
    expect(assertPlatformAdapter(adapter)).toBe(adapter);
  });

  it("rejects mismatched runtime capability metadata", () => {
    const adapter = makeAdapter({
      capabilities: detectCapabilities({ runtime: "node" })
    });
    expect(() => assertPlatformAdapter(adapter)).toThrowError(
      expect.objectContaining({ code: "INVALID_CAPABILITIES" })
    );
  });

  it("rejects missing clock and secure random implementations", () => {
    const missingClock = makeAdapter({ clock: undefined as never });
    expect(() => assertPlatformAdapter(missingClock)).toThrow(PlatformAdapterError);

    const missingRandom = makeAdapter({ random: undefined as never });
    expect(() => assertPlatformAdapter(missingRandom)).toThrowError(
      expect.objectContaining({ code: "INVALID_ADAPTER" })
    );
  });

  it("rejects incomplete optional adapters", () => {
    const adapter = makeAdapter({
      transport: {} as PlatformAdapter["transport"]
    });
    expect(() => assertPlatformAdapter(adapter)).toThrowError(
      expect.objectContaining({ code: "INVALID_ADAPTER" })
    );
  });
});
