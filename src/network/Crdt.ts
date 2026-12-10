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

/** Stable JSON encoding used as the OR-Set element identity and signature input. */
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
    if (!this.components.has(this.actorId) && this.components.size >= this.maxActors) {
      throw new RangeError("GCounter exceeds the configured actor limit.");
    }
    this.components.set(this.actorId, next);
    const total = this.value;
    this.onChange();
    return total;
  }

  merge(state: unknown): boolean {
    if (!isPlainObject(state) || !isPlainObject(state.components)) {
      throw new TypeError("Invalid GCounter state.");
    }
    const entries = Object.entries(state.components);
    if (entries.length > this.maxActors) throw new RangeError("GCounter exceeds the configured actor limit.");
    const merged = new Map(this.components);
    for (const [actor, count] of entries) {
      validActor(actor);
      if (!Number.isSafeInteger(count) || (count as number) < 0) {
        throw new TypeError("GCounter components must be non-negative safe integers.");
      }
      merged.set(actor, Math.max(merged.get(actor) ?? 0, count as number));
    }
    if (merged.size > this.maxActors) throw new RangeError("GCounter exceeds the configured actor limit.");
    let total = 0;
    for (const count of merged.values()) {
      total += count;
      if (!Number.isSafeInteger(total)) throw new RangeError("GCounter total exceeds the safe integer range.");
    }
    let changed = false;
    for (const [actor, count] of merged) {
      if (count > (this.components.get(actor) ?? 0)) changed = true;
    }
    if (changed) {
      this.components.clear();
      for (const [actor, count] of merged) this.components.set(actor, count);
    }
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
 * Remove tombstones only tags observed locally; concurrent unseen adds survive.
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
    const entry = this.entries.get(canonicalJson(value));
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
    if (this.totalTags() + 1 > this.maxTags) throw new RangeError("ORSet exceeds the configured tag limit.");
    const tag = `${this.actorId}#${++this.sequence}`;
    if (!entry) {
      entry = { value: cloned, tags: new Set<string>() };
      this.entries.set(key, entry);
    }
    entry.tags.add(tag);
    this.onChange();
    return true;
  }

  remove(value: T): boolean {
    const entry = this.entries.get(canonicalJson(value));
    if (!entry) return false;
    const observed = [...entry.tags].filter(tag => !this.removed.has(tag));
    if (observed.length === 0) return false;
    if (this.totalTags() + observed.length > this.maxTags) {
      throw new RangeError("ORSet exceeds the configured tag limit.");
    }
    for (const tag of observed) this.removed.add(tag);
    this.onChange();
    return true;
  }

  merge(state: unknown): boolean {
    if (!isPlainObject(state) || !Array.isArray(state.entries) || !Array.isArray(state.removed)) {
      throw new TypeError("Invalid ORSet state.");
    }
    const parsedEntries: Array<{ key: string; value: T; tags: string[] }> = [];
    const incomingTagOwners = new Map<string, string>();
    for (const item of state.entries) {
      if (!isPlainObject(item) || !Array.isArray(item.tags) || item.tags.length === 0) {
        throw new TypeError("Invalid ORSet entry.");
      }
      const key = canonicalJson(item.value);
      const tags = item.tags.map((tag: unknown) => {
        if (typeof tag !== "string" || tag.length === 0 || tag.length > 256) {
          throw new TypeError("Invalid ORSet add tag.");
        }
        const previous = incomingTagOwners.get(tag);
        if (previous !== undefined && previous !== key) throw new TypeError("An ORSet tag cannot identify multiple values.");
        incomingTagOwners.set(tag, key);
        return tag;
      });
      parsedEntries.push({ key, value: JSON.parse(key) as T, tags });
    }
    const removed = state.removed.map((tag: unknown) => {
      if (typeof tag !== "string" || tag.length === 0 || tag.length > 256) {
        throw new TypeError("Invalid ORSet remove tag.");
      }
      return tag;
    });
    if (new Set(removed).size !== removed.length) throw new TypeError("ORSet remove tags must be unique.");

    const mergedEntries = new Map<string, Set<string>>();
    for (const [key, entry] of this.entries) mergedEntries.set(key, new Set(entry.tags));
    for (const item of parsedEntries) {
      let tags = mergedEntries.get(item.key);
      if (!tags) {
        tags = new Set<string>();
        mergedEntries.set(item.key, tags);
      }
      for (const tag of item.tags) {
        for (const [otherKey, otherTags] of mergedEntries) {
          if (otherKey !== item.key && otherTags.has(tag)) {
            throw new TypeError("An ORSet tag cannot identify multiple values.");
          }
        }
        tags.add(tag);
      }
    }
    const mergedRemoved = new Set([...this.removed, ...removed]);
    const totalTags = mergedRemoved.size + [...mergedEntries.values()].reduce((sum, tags) => sum + tags.size, 0);
    if (mergedEntries.size > this.maxEntries) throw new RangeError("ORSet exceeds the configured element limit.");
    if (totalTags > this.maxTags) throw new RangeError("ORSet exceeds the configured tag limit.");

    let changed = mergedRemoved.size !== this.removed.size;
    for (const [key, tags] of mergedEntries) {
      const current = this.entries.get(key);
      if (!current || tags.size !== current.tags.size) changed = true;
    }
    if (!changed) return false;

    for (const [key, tags] of mergedEntries) {
      let entry = this.entries.get(key);
      if (!entry) {
        const parsed = parsedEntries.find(item => item.key === key);
        if (!parsed) throw new Error("ORSet merge invariant failed.");
        entry = { value: cloneValue(parsed.value), tags: new Set<string>() };
        this.entries.set(key, entry);
      }
      entry.tags.clear();
      for (const tag of tags) entry.tags.add(tag);
      for (const tag of tags) {
        const match = tag.match(/^(.*)#([1-9][0-9]*)$/);
        if (match?.[1] === this.actorId) {
          const sequence = Number(match[2]);
          if (Number.isSafeInteger(sequence)) this.sequence = Math.max(this.sequence, sequence);
        }
      }
    }
    this.removed.clear();
    for (const tag of mergedRemoved) this.removed.add(tag);
    return true;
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
