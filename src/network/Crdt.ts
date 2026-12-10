export interface GCounterState {
  components: Record<string, number>;
}

export interface ORSetEntry<T> {
  value: T;
  tags: string[];
}

export interface ORSetState<T> {
  entries: ORSetEntry<T>[];
  removed: string[];
}

export type CrdtChangeListener = () => void;

function validActor(actorId: string): void {
  if (typeof actorId !== "string" || actorId.length === 0 || actorId.length > 128) {
    throw new TypeError("CRDT actor ID must contain between 1 and 128 characters.");
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Stable JSON encoding used as the OR-Set element identity. */
export function canonicalJson(value: unknown): string {
  const visit = (item: unknown, depth: number): unknown => {
    if (depth > 64) throw new RangeError("CRDT values exceed the maximum nesting depth.");
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (Array.isArray(item)) return item.map(child => visit(child, depth + 1));
    if (isPlainObject(item)) {
      const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(item).sort()) {
        if (key === "__proto__" || key === "prototype" || key === "constructor") {
          throw new TypeError("CRDT values cannot contain prototype-sensitive property names.");
        }
        result[key] = visit(item[key], depth + 1);
      }
      return result;
    }
    throw new TypeError("CRDT values must contain only JSON primitives, arrays and plain objects.");
  };
  return JSON.stringify(visit(value, 0));
}

function cloneValue<T>(value: T): T {
  return JSON.parse(canonicalJson(value)) as T;
}

/**
 * Grow-only counter (G-Counter).
 * Merge takes the per-actor maximum, so it is associative, commutative and idempotent.
 */
export class GCounter {
  private readonly components = new Map<string, number>();

  constructor(
    readonly actorId: string,
    private readonly onChange: CrdtChangeListener = () => {},
    private readonly maxActors = 256
  ) {
    validActor(actorId);
    if (!Number.isSafeInteger(maxActors) || maxActors <= 0) {
      throw new RangeError("maxActors must be a positive safe integer.");
    }
  }

  get value(): number {
    let total = 0;
    for (const count of this.components.values()) {
      total += count;
      if (!Number.isSafeInteger(total)) throw new RangeError("GCounter total exceeds the safe integer range.");
    }
    return total;
  }

  increment(amount = 1): number {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new RangeError("GCounter increment must be a positive safe integer.");
    }
    const next = (this.components.get(this.actorId) ?? 0) + amount;
    if (!Number.isSafeInteger(next)) throw new RangeError("GCounter actor component is exhausted.");
    this.components.set(this.actorId, next);
    this.onChange();
    return this.value;
  }

  merge(state: unknown): boolean {
    if (!state || typeof state !== "object" || Array.isArray(state)
      || !("components" in state) || !state.components || typeof state.components !== "object"
      || Array.isArray(state.components)) {
      throw new TypeError("Invalid GCounter state.");
    }
    const incoming = state.components as Record<string, unknown>;
    const entries = Object.entries(incoming);
    if (entries.length > this.maxActors) throw new RangeError("GCounter exceeds the configured actor limit.");
    const parsed: Array<[string, number]> = [];
    for (const [actor, count] of entries) {
      validActor(actor);
      if (!Number.isSafeInteger(count) || (count as number) < 0) {
        throw new TypeError("GCounter components must be non-negative safe integers.");
      }
      parsed.push([actor, count as number]);
    }
    let changed = false;
    for (const [actor, count] of parsed) {
      if (count > (this.components.get(actor) ?? 0)) {
        this.components.set(actor, count);
        changed = true;
      }
    }
    if (changed) this.value;
    return changed;
  }

  exportState(): GCounterState {
    const components: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const [actor, count] of [...this.components.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      components[actor] = count;
    }
    return { components };
  }
}

/**
 * Observed-Remove Set (OR-Set).
 * Remove only tombstones tags observed locally; concurrent unseen adds survive.
 * Merge unions additions and tombstones, making state merge associative, commutative and idempotent.
 */
export class ORSet<T = unknown> {
  private readonly entries = new Map<string, { value: T; tags: Set<string> }>();
  private readonly removed = new Set<string>();
  private sequence = 0;

  constructor(
    readonly actorId: string,
    private readonly onChange: CrdtChangeListener = () => {},
    private readonly maxEntries = 5000,
    private readonly maxTags = 20000
  ) {
    validActor(actorId);
    for (const [name, value] of [["maxEntries", maxEntries], ["maxTags", maxTags]] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer.`);
    }
  }

  get size(): number {
    return this.values().length;
  }

  has(value: T): boolean {
    const key = canonicalJson(value);
    const entry = this.entries.get(key);
    return !!entry && [...entry.tags].some(tag => !this.removed.has(tag));
  }

  values(): T[] {
    const result: T[] = [];
    for (const entry of this.entries.values()) {
      if ([...entry.tags].some(tag => !this.removed.has(tag))) result.push(cloneValue(entry.value));
    }
    return result;
  }

  add(value: T): boolean {
    const key = canonicalJson(value);
    const cloned = JSON.parse(key) as T;
    let entry = this.entries.get(key);
    if (entry && [...entry.tags].some(tag => !this.removed.has(tag))) return false;
    if (!entry && this.entries.size >= this.maxEntries) {
      throw new RangeError("ORSet exceeds the configured element limit.");
    }
    if (this.sequence >= Number.MAX_SAFE_INTEGER - 1) throw new RangeError("ORSet actor sequence is exhausted.");
    const tag = `${this.actorId}#${++this.sequence}`;
    if (this.totalTags() >= this.maxTags) throw new RangeError("ORSet exceeds the configured tag limit.");
    if (!entry) {
      entry = { value: cloned, tags: new Set<string>() };
      this.entries.set(key, entry);
    }
    entry.tags.add(tag);
    this.onChange();
    return true;
  }

  remove(value: T): boolean {
    const key = canonicalJson(value);
    const entry = this.entries.get(key);
    if (!entry) return false;
    const observed = [...entry.tags].filter(tag => !this.removed.has(tag));
    if (observed.length === 0) return false;
    for (const tag of observed) this.removed.add(tag);
    this.onChange();
    return true;
  }

  merge(state: unknown): boolean {
    if (!state || typeof state !== "object" || Array.isArray(state)
      || !Array.isArray((state as ORSetState<unknown>).entries)
      || !Array.isArray((state as ORSetState<unknown>).removed)) {
      throw new TypeError("Invalid ORSet state.");
    }
    const input = state as ORSetState<unknown>;
    if (input.entries.length > this.maxEntries || input.removed.length > this.maxTags) {
      throw new RangeError("ORSet state exceeds configured limits.");
    }

    const parsedEntries: Array<{ key: string; value: T; tags: string[] }> = [];
    let incomingTags = 0;
    for (const item of input.entries) {
      if (!item || typeof item !== "object" || !Array.isArray(item.tags) || item.tags.length === 0) {
        throw new TypeError("Invalid ORSet entry.");
      }
      const key = canonicalJson(item.value);
      const tags = item.tags.map(tag => {
        if (typeof tag !== "string" || tag.length === 0 || tag.length > 256) {
          throw new TypeError("Invalid ORSet add tag.");
        }
        return tag;
      });
      incomingTags += tags.length;
      parsedEntries.push({ key, value: JSON.parse(key) as T, tags });
    }
    const removed = input.removed.map(tag => {
      if (typeof tag !== "string" || tag.length === 0 || tag.length > 256) {
        throw new TypeError("Invalid ORSet remove tag.");
      }
      return tag;
    });
    if (incomingTags + removed.length > this.maxTags) {
      throw new RangeError("ORSet state exceeds the configured tag limit.");
    }

    let changed = false;
    for (const item of parsedEntries) {
      let entry = this.entries.get(item.key);
      if (!entry) {
        if (this.entries.size >= this.maxEntries) throw new RangeError("ORSet exceeds the configured element limit.");
        entry = { value: item.value, tags: new Set<string>() };
        this.entries.set(item.key, entry);
      }
      for (const tag of item.tags) {
        if (!entry.tags.has(tag)) {
          entry.tags.add(tag);
          changed = true;
        }
        const match = tag.match(/^(.*)#([1-9][0-9]*)$/);
        if (match?.[1] === this.actorId) {
          const sequence = Number(match[2]);
          if (Number.isSafeInteger(sequence)) this.sequence = Math.max(this.sequence, sequence);
        }
      }
    }
    for (const tag of removed) {
      if (!this.removed.has(tag)) {
        this.removed.add(tag);
        changed = true;
      }
    }
    if (this.totalTags() > this.maxTags) throw new RangeError("ORSet exceeds the configured tag limit.");
    return changed;
  }

  exportState(): ORSetState<T> {
    return {
      entries: [...this.entries.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, entry]) => ({
          value: cloneValue(entry.value),
          tags: [...entry.tags].sort()
        })),
      removed: [...this.removed].sort()
    };
  }

  private totalTags(): number {
    let count = this.removed.size;
    for (const entry of this.entries.values()) count += entry.tags.size;
    return count;
  }
}
