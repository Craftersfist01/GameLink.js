import { describe, expect, it, vi } from "vitest";
import { detectCapabilities } from "../src/core/ModuleRegistry";

describe("detectCapabilities", () => {
  it("reports a stable capability snapshot and supports deterministic overrides", () => {
    const capabilities = detectCapabilities({
      runtime: "browser",
      secureContext: true,
      features: { webRTC: true, indexedDB: false }
    });

    expect(capabilities.runtime).toBe("browser");
    expect(capabilities.secureContext).toBe(true);
    expect(capabilities.features.secureContext).toBe(true);
    expect(capabilities.features.webRTC).toBe(true);
    expect(capabilities.features.indexedDB).toBe(false);
    expect(Object.isFrozen(capabilities)).toBe(true);
    expect(Object.isFrozen(capabilities.features)).toBe(true);
  });
});
