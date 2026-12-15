export type RuntimeCapability =
  | "webRTC"
  | "indexedDB"
  | "webCrypto"
  | "broadcastChannel"
  | "webSocket"
  | "serviceWorker"
  | "secureContext";

export interface RuntimeCapabilities {
  runtime: "browser" | "worker" | "node" | "unknown";
  secureContext: boolean;
  features: Readonly<Record<RuntimeCapability, boolean>>;
}

export type CapabilityOverrides = Partial<RuntimeCapabilities> & {
  features?: Partial<Record<RuntimeCapability, boolean>>;
};

export function detectCapabilities(overrides: CapabilityOverrides = {}): RuntimeCapabilities {
  const root = globalThis as typeof globalThis & {
    RTCPeerConnection?: unknown;
    indexedDB?: unknown;
    BroadcastChannel?: unknown;
    WebSocket?: unknown;
    navigator?: { serviceWorker?: unknown };
    isSecureContext?: boolean;
    process?: unknown;
    WorkerGlobalScope?: unknown;
  };

  const runtime: RuntimeCapabilities["runtime"] =
    typeof window !== "undefined" ? "browser" :
    typeof root.WorkerGlobalScope !== "undefined" ? "worker" :
    typeof root.process !== "undefined" ? "node" : "unknown";

  const detected: Record<RuntimeCapability, boolean> = {
    webRTC: typeof root.RTCPeerConnection === "function",
    indexedDB: typeof root.indexedDB !== "undefined",
    webCrypto: typeof globalThis.crypto?.subtle !== "undefined",
    broadcastChannel: typeof root.BroadcastChannel === "function",
    webSocket: typeof root.WebSocket === "function",
    serviceWorker: typeof root.navigator?.serviceWorker !== "undefined",
    secureContext: root.isSecureContext === true
  };

  const features = Object.freeze({
    ...detected,
    ...overrides.features,
    secureContext: overrides.secureContext ?? overrides.features?.secureContext ?? detected.secureContext
  });
  return Object.freeze({
    runtime: overrides.runtime ?? runtime,
    secureContext: features.secureContext,
    features
  });
}

export interface GameLinkModuleContext {
  readonly capabilities: RuntimeCapabilities;
  readonly [key: string]: unknown;
}

export interface GameLinkModule<TContext extends GameLinkModuleContext = GameLinkModuleContext> {
  readonly id: string;
  readonly dependencies?: readonly string[];
  readonly requires?: readonly RuntimeCapability[];
  initialize(context: TContext): void | (() => void | Promise<void>) | {
    destroy?(): void | Promise<void>;
  } | Promise<void | (() => void | Promise<void>) | { destroy?(): void | Promise<void> }>;
}

export type ModuleRegistryState = "registered" | "initializing" | "initialized" | "destroyed";

interface RegisteredModule<TContext extends GameLinkModuleContext> {
  definition: GameLinkModule<TContext>;
  state: ModuleRegistryState;
  cleanup: (() => void | Promise<void>) | undefined;
}

export class ModuleRegistryError extends Error {
  constructor(
    message: string,
    readonly code: "DUPLICATE_MODULE" | "INVALID_MODULE" | "UNKNOWN_MODULE" |
      "DEPENDENCY_CYCLE" | "MISSING_CAPABILITY" | "INVALID_STATE"
  ) {
    super(message);
    this.name = "ModuleRegistryError";
  }
}

/** Registers optional modules and initializes them in dependency order. */
export class ModuleRegistry<TContext extends GameLinkModuleContext = GameLinkModuleContext> {
  private readonly modules = new Map<string, RegisteredModule<TContext>>();
  private enabled = new Set<string>();
  private initializedOrder: string[] = [];
  private state: "idle" | "initializing" | "initialized" | "destroyed" = "idle";

  register(module: GameLinkModule<TContext>): this {
    if (this.state !== "idle") {
      throw new ModuleRegistryError("Modules can only be registered before initialization.", "INVALID_STATE");
    }
    if (!module || !/^[a-z][a-z0-9._-]*$/i.test(module.id) || typeof module.initialize !== "function") {
      throw new ModuleRegistryError("A module needs a valid id and an initialize() function.", "INVALID_MODULE");
    }
    if (this.modules.has(module.id)) {
      throw new ModuleRegistryError(`Module "${module.id}" is already registered.`, "DUPLICATE_MODULE");
    }
    if (module.dependencies?.includes(module.id)) {
      throw new ModuleRegistryError(`Module "${module.id}" cannot depend on itself.`, "DEPENDENCY_CYCLE");
    }
    this.modules.set(module.id, { definition: module, state: "registered", cleanup: undefined });
    return this;
  }

  enable(ids: readonly string[]): this {
    if (this.state !== "idle") {
      throw new ModuleRegistryError("Modules can only be enabled before initialization.", "INVALID_STATE");
    }
    this.enabled = new Set(ids);
    return this;
  }

  get registeredIds(): readonly string[] {
    return [...this.modules.keys()];
  }

  get enabledIds(): readonly string[] {
    return [...this.enabled];
  }

  get initializedIds(): readonly string[] {
    return [...this.initializedOrder];
  }

  getState(id: string): ModuleRegistryState | undefined {
    return this.modules.get(id)?.state;
  }

  async initialize(context: TContext, requestedIds: readonly string[] = [...this.enabled]): Promise<void> {
    if (this.state === "initialized") return;
    if (this.state !== "idle") {
      throw new ModuleRegistryError("The module registry cannot be initialized in its current state.", "INVALID_STATE");
    }

    const order = this.resolveOrder(requestedIds);
    this.state = "initializing";
    try {
      for (const id of order) {
        const entry = this.modules.get(id)!;
        const missing = (entry.definition.requires ?? []).filter(
          capability => !context.capabilities.features[capability]
        );
        if (missing.length) {
          throw new ModuleRegistryError(
            `Module "${id}" requires unavailable capabilities: ${missing.join(", ")}.`,
            "MISSING_CAPABILITY"
          );
        }

        entry.state = "initializing";
        const result = await entry.definition.initialize(context);
        if (typeof result === "function") entry.cleanup = result;
        else if (result && typeof result.destroy === "function") entry.cleanup = () => result.destroy!();
        entry.state = "initialized";
        this.initializedOrder.push(id);
      }
      this.state = "initialized";
    } catch (error) {
      for (const entry of this.modules.values()) {
        if (entry.state === "initializing") entry.state = "registered";
      }
      try {
        await this.cleanupInitialized();
      } catch (cleanupError) {
        this.state = "idle";
        throw new AggregateError([error, cleanupError], "Module initialization failed and rollback was incomplete.");
      }
      this.state = "idle";
      throw error;
    }
  }

  async destroy(): Promise<void> {
    if (this.state === "destroyed") return;
    if (this.state === "initializing") {
      throw new ModuleRegistryError("Cannot destroy the registry while initialization is in progress.", "INVALID_STATE");
    }
    await this.cleanupInitialized();
    this.state = "destroyed";
  }

  private resolveOrder(requestedIds: readonly string[]): string[] {
    const order: string[] = [];
    const visiting = new Set<string>();
    const visited = new Set<string>();

    const visit = (id: string): void => {
      const entry = this.modules.get(id);
      if (!entry) throw new ModuleRegistryError(`Module "${id}" is not registered.`, "UNKNOWN_MODULE");
      if (visited.has(id)) return;
      if (visiting.has(id)) {
        throw new ModuleRegistryError(`Circular module dependency detected at "${id}".`, "DEPENDENCY_CYCLE");
      }
      visiting.add(id);
      for (const dependency of entry.definition.dependencies ?? []) visit(dependency);
      visiting.delete(id);
      visited.add(id);
      order.push(id);
    };

    for (const id of requestedIds) visit(id);
    return order;
  }

  private async cleanupInitialized(): Promise<void> {
    const errors: unknown[] = [];
    for (const id of [...this.initializedOrder].reverse()) {
      const entry = this.modules.get(id)!;
      try {
        await entry.cleanup?.();
      } catch (error) {
        errors.push(error);
      }
      entry.cleanup = undefined;
      entry.state = "registered";
    }
    this.initializedOrder = [];
    if (errors.length) throw new AggregateError(errors, "One or more modules failed to clean up.");
  }
}
