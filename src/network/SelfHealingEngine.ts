import { EventEmitter } from "../core/EventEmitter";

export type SelfHealingMode = "auto" | "safe" | "manual";
export type SelfHealingRisk = "safe" | "guarded";

export interface SelfHealingOptions {
  /** auto runs all registered repairs; safe runs only safe repairs; manual only reports incidents. */
  mode?: SelfHealingMode;
  /** Maximum attempts for one report call. Defaults to 3. */
  maxAttempts?: number;
  /** Delay before retrying a failed repair. Defaults to 250 ms. */
  initialDelayMs?: number;
  /** Maximum retry delay. Defaults to 2000 ms. */
  maxDelayMs?: number;
  /** Suppress duplicate reports for this duration. Defaults to 5000 ms. */
  cooldownMs?: number;
  /** Set false to disable the engine entirely. Defaults to true. */
  enabled?: boolean;
}

export interface SelfHealingIncident {
  id: string;
  reason?: string;
  data?: unknown;
}

export interface SelfHealingRepairContext extends SelfHealingIncident {
  attempt: number;
}

export type SelfHealingRepair = (context: SelfHealingRepairContext) => void | boolean | Promise<void | boolean>;

export interface SelfHealingEvents {
  incident: SelfHealingIncident;
  repairstart: SelfHealingRepairContext;
  repairsuccess: SelfHealingRepairContext;
  repairfailed: SelfHealingRepairContext & { error: Error };
  manualrequired: SelfHealingIncident;
  unresolved: SelfHealingIncident;
}

export interface SelfHealingRepairOptions {
  /** Override the engine-wide retry limit for this repair. */
  maxAttempts?: number;
}

interface RepairRegistration {
  handler: SelfHealingRepair;
  risk: SelfHealingRisk;
  maxAttempts?: number;
}

function normalizeError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Event-driven recovery coordinator. It does no polling and creates no background
 * worker; retries are scheduled only after a registered repair actually fails.
 */
export class SelfHealingEngine {
  readonly events = new EventEmitter<SelfHealingEvents>();
  private readonly repairs = new Map<string, RepairRegistration>();
  private readonly inFlight = new Map<string, Promise<boolean>>();
  private readonly lastAttemptAt = new Map<string, number>();
  private readonly pendingDelays = new Set<() => void>();
  private readonly options: Required<SelfHealingOptions>;
  private closed = false;

  constructor(options: SelfHealingOptions = {}) {
    this.options = {
      enabled: options.enabled ?? true,
      mode: options.mode ?? "safe",
      maxAttempts: options.maxAttempts ?? 3,
      initialDelayMs: options.initialDelayMs ?? 250,
      maxDelayMs: options.maxDelayMs ?? 2000,
      cooldownMs: options.cooldownMs ?? 5000
    };
    if (!Number.isSafeInteger(this.options.maxAttempts) || this.options.maxAttempts < 1) {
      throw new RangeError("maxAttempts must be a positive safe integer.");
    }
    for (const [name, value] of Object.entries({
      initialDelayMs: this.options.initialDelayMs,
      maxDelayMs: this.options.maxDelayMs,
      cooldownMs: this.options.cooldownMs
    })) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`${name} must be a non-negative safe integer.`);
      }
    }
    if (this.options.maxDelayMs < this.options.initialDelayMs) {
      throw new RangeError("maxDelayMs must be greater than or equal to initialDelayMs.");
    }
    if (!["auto", "safe", "manual"].includes(this.options.mode)) {
      throw new TypeError("mode must be auto, safe or manual.");
    }
  }

  get enabled(): boolean {
    return this.options.enabled && !this.closed;
  }

  get mode(): SelfHealingMode {
    return this.options.mode;
  }

  get activeRepairs(): number {
    return this.inFlight.size;
  }

  registerRepair(
    id: string,
    handler: SelfHealingRepair,
    risk: SelfHealingRisk = "safe",
    options: SelfHealingRepairOptions = {}
  ): () => void {
    if (this.closed) throw new Error("SelfHealingEngine is closed.");
    if (!id.trim()) throw new TypeError("Repair id must not be empty.");
    if (typeof handler !== "function") throw new TypeError("Repair handler must be a function.");
    if (risk !== "safe" && risk !== "guarded") throw new TypeError("Repair risk must be safe or guarded.");
    if (options.maxAttempts !== undefined
      && (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1)) {
      throw new RangeError("Repair maxAttempts must be a positive safe integer.");
    }
    if (this.repairs.has(id)) throw new Error(`A repair named "${id}" is already registered.`);
    const registration: RepairRegistration = {
      handler, risk,
      ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts })
    };
    this.repairs.set(id, registration);
    return () => {
      if (this.repairs.get(id) === registration) this.repairs.delete(id);
    };
  }

  /** Report a fault. Duplicate reports are coalesced and rate-limited. */
  report(incident: SelfHealingIncident): Promise<boolean> {
    if (this.closed || !this.options.enabled) return Promise.resolve(false);
    if (!incident.id?.trim()) return Promise.reject(new TypeError("Incident id must not be empty."));
    this.events.emit("incident", incident);

    const existing = this.inFlight.get(incident.id);
    if (existing) return existing;

    const lastAttempt = this.lastAttemptAt.get(incident.id);
    if (lastAttempt !== undefined && Date.now() - lastAttempt < this.options.cooldownMs) {
      return Promise.resolve(false);
    }

    const registration = this.repairs.get(incident.id);
    if (!registration) {
      this.events.emit("unresolved", incident);
      return Promise.resolve(false);
    }
    if (this.options.mode === "manual" ||
      (this.options.mode === "safe" && registration.risk !== "safe")) {
      this.events.emit("manualrequired", incident);
      return Promise.resolve(false);
    }

    this.rememberAttempt(incident.id);
    let settle!: (result: boolean) => void;
    const task = new Promise<boolean>(resolve => { settle = resolve; });
    this.inFlight.set(incident.id, task);
    void this.execute(incident, registration).then(settle, () => settle(false));
    void task.finally(() => {
      if (this.inFlight.get(incident.id) === task) this.inFlight.delete(incident.id);
    });
    return task;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.repairs.clear();
    this.inFlight.clear();
    this.lastAttemptAt.clear();
    for (const cancel of this.pendingDelays) cancel();
    this.pendingDelays.clear();
    this.events.removeAllListeners();
  }

  private async execute(incident: SelfHealingIncident, registration: RepairRegistration): Promise<boolean> {
    const maxAttempts = registration.maxAttempts ?? this.options.maxAttempts;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.closed || this.repairs.get(incident.id) !== registration) return false;
      const context: SelfHealingRepairContext = { ...incident, attempt };
      this.events.emit("repairstart", context);
      try {
        const result = await registration.handler(context);
        if (this.closed || this.repairs.get(incident.id) !== registration) return false;
        if (result === false) throw new Error("Repair handler reported an unsuccessful recovery.");
        this.events.emit("repairsuccess", context);
        this.lastAttemptAt.delete(incident.id);
        return true;
      } catch (cause) {
        const error = normalizeError(cause);
        this.events.emit("repairfailed", { ...context, error });
        if (attempt >= maxAttempts || this.closed) break;
        const delay = Math.min(
          this.options.initialDelayMs * 2 ** (attempt - 1),
          this.options.maxDelayMs
        );
        if (delay > 0) await this.wait(delay);
      }
    }
    return false;
  }

  private wait(delayMs: number): Promise<void> {
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = (): void => {
        clearTimeout(timer);
        this.pendingDelays.delete(finish);
        resolve();
      };
      this.pendingDelays.add(finish);
      timer = setTimeout(finish, delayMs);
    });
  }

  private rememberAttempt(id: string): void {
    this.lastAttemptAt.delete(id);
    this.lastAttemptAt.set(id, Date.now());
    while (this.lastAttemptAt.size > 100) {
      const oldest = this.lastAttemptAt.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.lastAttemptAt.delete(oldest);
    }
  }
}
