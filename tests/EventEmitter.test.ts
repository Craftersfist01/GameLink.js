import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "../src/core/EventEmitter";

describe("EventEmitter", () => {
  it("notifies listeners and returns an unsubscribe function", () => {
    const emitter = new EventEmitter<{ ping: { value: number } }>();
    const listener = vi.fn();
    const off = emitter.on("ping", listener);

    emitter.emit("ping", { value: 42 });
    expect(listener).toHaveBeenCalledWith({ value: 42 });

    off();
    emitter.emit("ping", { value: 7 });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("supports once listeners", () => {
    const emitter = new EventEmitter<{ ready: undefined }>();
    const listener = vi.fn();
    emitter.once("ready", listener);
    emitter.emit("ready", undefined);
    emitter.emit("ready", undefined);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});