import { describe, expect, it, vi } from "vitest";
import { SelfHealingEngine } from "../src/network/SelfHealingEngine";

describe("SelfHealingEngine", () => {
  it("does not poll or run repairs until an incident is reported", async () => {
    const engine = new SelfHealingEngine();
    const repair = vi.fn();
    engine.registerRepair("peer-disconnected", repair);

    expect(repair).not.toHaveBeenCalled();
    expect(engine.activeRepairs).toBe(0);
    expect(await engine.report({ id: "unknown" })).toBe(false);
    expect(repair).not.toHaveBeenCalled();
    engine.close();
  });

  it("runs a safe repair once and coalesces duplicate reports", async () => {
    let finish!: () => void;
    const repair = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const engine = new SelfHealingEngine({ cooldownMs: 0 });
    engine.registerRepair("peer-disconnected", repair);

    const first = engine.report({ id: "peer-disconnected" });
    const second = engine.report({ id: "peer-disconnected" });
    expect(repair).toHaveBeenCalledTimes(1);
    finish();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(engine.activeRepairs).toBe(0);
    engine.close();
  });

  it("coalesces reports made synchronously inside a repair", async () => {
    const engine = new SelfHealingEngine({ cooldownMs: 0 });
    let nested: Promise<boolean> | undefined;
    const repair = vi.fn(() => {
      if (!nested) nested = engine.report({ id: "repair" });
    });
    engine.registerRepair("repair", repair);
    expect(await engine.report({ id: "repair" })).toBe(true);
    expect(await nested).toBe(true);
    expect(repair).toHaveBeenCalledTimes(1);
    engine.close();
  });

  it("does not retry an unregistered repair", async () => {
    const engine = new SelfHealingEngine({ initialDelayMs: 0, maxDelayMs: 0 });
    const repair = vi.fn(() => { unregister(); return false; });
    const unregister = engine.registerRepair("repair", repair);
    expect(await engine.report({ id: "repair" })).toBe(false);
    expect(repair).toHaveBeenCalledTimes(1);
    engine.close();
  });

  it("retries failed repairs with a bounded attempt count", async () => {
    const repair = vi.fn().mockRejectedValue(new Error("temporary"));
    const engine = new SelfHealingEngine({
      maxAttempts: 2,
      initialDelayMs: 0,
      maxDelayMs: 0,
      cooldownMs: 0
    });
    engine.registerRepair("resync", repair);

    expect(await engine.report({ id: "resync" })).toBe(false);
    expect(repair).toHaveBeenCalledTimes(2);
    engine.close();
  });


  it("supports a per-repair retry limit lower than the engine default", async () => {
    const repair = vi.fn().mockRejectedValue(new Error("temporary"));
    const engine = new SelfHealingEngine({
      maxAttempts: 4,
      initialDelayMs: 0,
      maxDelayMs: 0,
      cooldownMs: 0
    });
    engine.registerRepair("single-cycle", repair, "safe", { maxAttempts: 1 });
    expect(await engine.report({ id: "single-cycle" })).toBe(false);
    expect(repair).toHaveBeenCalledTimes(1);
    engine.close();
  });

  it("does not run guarded repairs in safe mode", async () => {
    const repair = vi.fn();
    const manual = vi.fn();
    const engine = new SelfHealingEngine();
    engine.registerRepair("restore-state", repair, "guarded");
    engine.events.on("manualrequired", manual);

    expect(await engine.report({ id: "restore-state" })).toBe(false);
    expect(repair).not.toHaveBeenCalled();
    expect(manual).toHaveBeenCalledTimes(1);
    engine.close();
  });

  it("supports manual mode, disabling and unregistering repairs", async () => {
    const repair = vi.fn();
    const manual = vi.fn();
    const engine = new SelfHealingEngine({ mode: "manual" });
    const unregister = engine.registerRepair("repair", repair);
    engine.events.on("manualrequired", manual);

    expect(await engine.report({ id: "repair" })).toBe(false);
    expect(manual).toHaveBeenCalledTimes(1);
    unregister();
    expect(await engine.report({ id: "repair" })).toBe(false);
    engine.close();

    const disabled = new SelfHealingEngine({ enabled: false });
    expect(await disabled.report({ id: "repair" })).toBe(false);
    disabled.close();
  });

  it("rejects invalid limits and duplicate repair registrations", () => {
    expect(() => new SelfHealingEngine({ maxAttempts: 0 })).toThrow("maxAttempts");
    const engine = new SelfHealingEngine();
    engine.registerRepair("same", () => undefined);
    expect(() => engine.registerRepair("same", () => undefined)).toThrow("already registered");
    expect(() => engine.registerRepair("invalid-limit", () => undefined, "safe", { maxAttempts: 0 }))
      .toThrow("positive safe integer");
    engine.close();
  });
});
