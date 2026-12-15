import { describe, expect, it, vi } from "vitest";
import {
  ModuleRegistry,
  ModuleRegistryError,
  detectCapabilities,
  type GameLinkModuleContext
} from "../src/core/ModuleRegistry";

function context(features: Partial<GameLinkModuleContext["capabilities"]["features"]> = {}): GameLinkModuleContext {
  return { capabilities: detectCapabilities({ features }) };
}

describe("ModuleRegistry", () => {
  it("initializes dependencies first and destroys modules in reverse order", async () => {
    const registry = new ModuleRegistry();
    const calls: string[] = [];
    registry.register({
      id: "storage",
      initialize: () => {
        calls.push("storage:init");
        return () => { calls.push("storage:destroy"); };
      }
    });
    registry.register({
      id: "lobby",
      dependencies: ["storage"],
      initialize: () => {
        calls.push("lobby:init");
        return { destroy: () => { calls.push("lobby:destroy"); } };
      }
    });

    await registry.initialize(context(), ["lobby"]);
    expect(registry.initializedIds).toEqual(["storage", "lobby"]);
    expect(calls).toEqual(["storage:init", "lobby:init"]);

    await registry.destroy();
    await registry.destroy();
    expect(calls).toEqual([
      "storage:init", "lobby:init", "lobby:destroy", "storage:destroy"
    ]);
    expect(registry.getState("storage")).toBe("registered");
  });

  it("rejects unknown modules, duplicate registrations and dependency cycles", async () => {
    const registry = new ModuleRegistry();
    registry.register({ id: "a", dependencies: ["b"], initialize: vi.fn() });
    registry.register({ id: "b", dependencies: ["a"], initialize: vi.fn() });

    await expect(registry.initialize(context(), ["missing"])).rejects.toMatchObject({
      code: "UNKNOWN_MODULE"
    });
    await expect(registry.initialize(context(), ["a"])).rejects.toMatchObject({
      code: "DEPENDENCY_CYCLE"
    });
    expect(() => registry.register({ id: "a", initialize: vi.fn() })).toThrow(ModuleRegistryError);
  });

  it("fails clearly when a required runtime capability is missing", async () => {
    const registry = new ModuleRegistry();
    registry.register({
      id: "multiplayer",
      requires: ["webRTC"],
      initialize: vi.fn()
    });

    await expect(registry.initialize(context({ webRTC: false }), ["multiplayer"])).rejects.toMatchObject({
      code: "MISSING_CAPABILITY"
    });
  });

  it("rolls back already initialized modules when a later module fails", async () => {
    const registry = new ModuleRegistry();
    const cleanup = vi.fn();
    registry.register({ id: "first", initialize: () => cleanup });
    registry.register({
      id: "second",
      dependencies: ["first"],
      initialize: () => { throw new Error("module failed"); }
    });

    await expect(registry.initialize(context(), ["second"])).rejects.toThrow("module failed");
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(registry.initializedIds).toEqual([]);
  });

  it("does not initialize unrequested optional modules", async () => {
    const registry = new ModuleRegistry();
    const unused = vi.fn();
    const selected = vi.fn();
    registry.register({ id: "chat", initialize: unused });
    registry.register({ id: "storage", initialize: selected });

    await registry.initialize(context(), ["storage"]);
    expect(selected).toHaveBeenCalledTimes(1);
    expect(unused).not.toHaveBeenCalled();
    await registry.destroy();
  });
});
