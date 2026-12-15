import type { RuntimeCapabilities } from "./ModuleRegistry";
import type { DatabaseAdapter, DatabaseOptions } from "../database/types";

export type PlatformTimerHandle = unknown;

export interface PlatformClockAdapter {
  /** Monotonic time in milliseconds, suitable for measuring durations. */
  now(): number;
  setTimeout(callback: () => void, delayMs: number): PlatformTimerHandle;
  clearTimeout(handle: PlatformTimerHandle): void;
}

export interface PlatformRandomAdapter {
  /** Returns cryptographically secure random bytes or throws when unavailable. */
  bytes(length: number): Uint8Array;
}

export interface PlatformStorageAdapter {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  close(): void | Promise<void>;
}

export type PlatformDeliveryMode = "reliable" | "unreliable";

export interface PlatformTransportMessage {
  readonly data: Uint8Array;
  readonly delivery: PlatformDeliveryMode;
  readonly senderId: string;
}

export interface PlatformTransportConnection {
  readonly state: "connecting" | "open" | "closing" | "closed" | "failed";
  send(data: Uint8Array, delivery?: PlatformDeliveryMode): void;
  onMessage(listener: (message: PlatformTransportMessage) => void): () => void;
  onStateChange(listener: (state: PlatformTransportConnection["state"]) => void): () => void;
  close(): void | Promise<void>;
}

export interface PlatformTransportOptions {
  readonly peerId: string;
  readonly reliable?: boolean;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface PlatformTransportAdapter {
  connect(options: PlatformTransportOptions): Promise<PlatformTransportConnection>;
}

export interface PlatformCryptoAdapter {
  digest(data: Uint8Array, algorithm?: "SHA-256" | "SHA-384" | "SHA-512"): Promise<Uint8Array>;
  sign(data: Uint8Array, privateKey: unknown): Promise<Uint8Array>;
  verify(data: Uint8Array, signature: Uint8Array, publicKey: unknown): Promise<boolean>;
}

export interface PlatformAdapter {
  /** Stable identifier such as "browser", "node" or "godot". */
  readonly id: string;
  readonly runtime: RuntimeCapabilities["runtime"];
  /** Capabilities must describe the actual runtime, not desired features. */
  readonly capabilities: RuntimeCapabilities;
  readonly clock: PlatformClockAdapter;
  readonly random: PlatformRandomAdapter;
  readonly storage?: PlatformStorageAdapter;
  /** Creates the native collection database adapter for the supplied GameLink database options. */
  readonly createDatabaseAdapter?: (options: DatabaseOptions) => Promise<DatabaseAdapter>;
  readonly transport?: PlatformTransportAdapter;
  readonly crypto?: PlatformCryptoAdapter;
}

export class PlatformAdapterError extends Error {
  constructor(message: string, readonly code: "INVALID_ADAPTER" | "INVALID_CAPABILITIES") {
    super(message);
    this.name = "PlatformAdapterError";
  }
}

/**
 * Validates the minimum shape of a platform adapter before it is exposed to modules.
 * This intentionally does not probe or instantiate platform APIs.
 */
export function assertPlatformAdapter(value: PlatformAdapter): PlatformAdapter {
  if (!value || typeof value !== "object") {
    throw new PlatformAdapterError("A platform adapter object is required.", "INVALID_ADAPTER");
  }
  if (typeof value.id !== "string" || !/^[a-z][a-z0-9._-]*$/i.test(value.id)) {
    throw new PlatformAdapterError("Platform adapter id must be a non-empty identifier.", "INVALID_ADAPTER");
  }
  if (!["browser", "worker", "node", "unknown"].includes(value.runtime)) {
    throw new PlatformAdapterError("Platform adapter runtime is not supported.", "INVALID_ADAPTER");
  }
  if (!value.capabilities || typeof value.capabilities !== "object"
    || !value.capabilities.features || typeof value.capabilities.features !== "object") {
    throw new PlatformAdapterError("Platform adapter must expose a runtime capability snapshot.", "INVALID_CAPABILITIES");
  }
  if (value.capabilities.runtime !== value.runtime) {
    throw new PlatformAdapterError("Platform adapter runtime and capability runtime must match.", "INVALID_CAPABILITIES");
  }
  if (typeof value.clock?.now !== "function"
    || typeof value.clock.setTimeout !== "function"
    || typeof value.clock.clearTimeout !== "function") {
    throw new PlatformAdapterError("Platform adapter must implement the clock contract.", "INVALID_ADAPTER");
  }
  if (typeof value.random?.bytes !== "function") {
    throw new PlatformAdapterError("Platform adapter must implement secure random bytes.", "INVALID_ADAPTER");
  }
  if (value.storage && (
    typeof value.storage.get !== "function"
    || typeof value.storage.set !== "function"
    || typeof value.storage.delete !== "function"
    || typeof value.storage.clear !== "function"
    || typeof value.storage.close !== "function"
  )) {
    throw new PlatformAdapterError("Platform storage adapter does not implement the required contract.", "INVALID_ADAPTER");
  }
  if (value.createDatabaseAdapter && typeof value.createDatabaseAdapter !== "function") {
    throw new PlatformAdapterError("Platform database adapter factory must be a function.", "INVALID_ADAPTER");
  }
  if (value.transport && typeof value.transport.connect !== "function") {
    throw new PlatformAdapterError("Platform transport adapter does not implement connect().", "INVALID_ADAPTER");
  }
  if (value.crypto && (
    typeof value.crypto.digest !== "function"
    || typeof value.crypto.sign !== "function"
    || typeof value.crypto.verify !== "function"
  )) {
    throw new PlatformAdapterError("Platform crypto adapter does not implement the required contract.", "INVALID_ADAPTER");
  }
  return value;
}
