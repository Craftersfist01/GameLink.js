export interface GCounterState {
  components: Record<string, number>;
}

export interface ORSetEntry<T> {
  value: T;
  tags: string[];
}

export interface ORSetRemovedRange { start: number; end: number; }

export interface ORSetState<T> {
  entries: ORSetEntry<T>[];
  removed: string[];
  removedRanges?: Record<string, ORSetRemovedRange[]>;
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
  private readonly removedRanges = new Map<string, ORSetRemovedRange[]>();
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
    return !!entry && [...entry.tags].some(tag => !this.isRemoved(tag));
  }

  values(): T[] {
    const result: T[] = [];
    for (const entry of this.entries.values()) {
      if ([...entry.tags].some(tag => !this.isRemoved(tag))) result.push(cloneValue(entry.value));
    }
    return result;
  }

  add(value: T): boolean {
    const key = canonicalJson(value);
    const cloned = JSON.parse(key) as T;
    let entry = this.entries.get(key);
    if (entry && [...entry.tags].some(tag => !this.isRemoved(tag))) return false;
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
    const observed = [...entry.tags].filter(tag => !this.isRemoved(tag));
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
    if (state.entries.length > this.maxEntries || state.removed.length > this.maxTags) {
      throw new RangeError("ORSet state exceeds the configured element or tag limit.");
    }
    const parsedEntries: Array<{ key: string; value: T; tags: string[] }> = [];
    const incomingTagOwners = new Map<string, string>();
    for (const item of state.entries) {
      if (!isPlainObject(item) || !Array.isArray(item.tags) || item.tags.length === 0) {
        throw new TypeError("Invalid ORSet entry.");
      }
      if (item.tags.length > this.maxTags) throw new RangeError("ORSet entry exceeds the configured tag limit.");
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
      if (typeof tag !== "string" || tag.length === 0 || tag.length > 256) throw new TypeError("Invalid ORSet remove tag.");
      this.parseTag(tag);
      return tag;
    });
    if (new Set(removed).size !== removed.length) throw new TypeError("ORSet remove tags must be unique.");

    const incomingRanges = new Map<string, ORSetRemovedRange[]>();
    if (state.removedRanges !== undefined) {
      if (!isPlainObject(state.removedRanges)) throw new TypeError("Invalid ORSet removed ranges.");
      const rangeEntries = Object.entries(state.removedRanges);
      if (rangeEntries.length > this.maxTags) throw new RangeError("ORSet removed ranges exceed the configured actor limit.");
      for (const [actor, ranges] of rangeEntries) {
        validActor(actor);
        if (!Array.isArray(ranges)) throw new TypeError("Invalid ORSet removed range list.");
        if (ranges.length > this.maxTags) throw new RangeError("ORSet removed range list exceeds the configured limit.");
        const parsedRanges = ranges.map((range: unknown) => {
          if (!isPlainObject(range) || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)
            || (range.start as number) <= 0 || (range.end as number) < (range.start as number)) {
            throw new TypeError("Invalid ORSet removed range.");
          }
          return { start: range.start as number, end: range.end as number };
        });
        incomingRanges.set(actor, this.normalizeRanges(parsedRanges));
      }
    }

    const mergedEntries = new Map<string, Set<string>>();
    for (const [key, entry] of this.entries) mergedEntries.set(key, new Set(entry.tags));
    for (const item of parsedEntries) {
      let tags = mergedEntries.get(item.key);
      if (!tags) { tags = new Set<string>(); mergedEntries.set(item.key, tags); }
      for (const tag of item.tags) {
        for (const [otherKey, otherTags] of mergedEntries) {
          if (otherKey !== item.key && otherTags.has(tag)) throw new TypeError("An ORSet tag cannot identify multiple values.");
        }
        tags.add(tag);
      }
    }

    const mergedRemoved = new Set([...this.removed, ...removed]);
    const mergedRanges = new Map<string, ORSetRemovedRange[]>();
    for (const [actor, ranges] of this.removedRanges) mergedRanges.set(actor, [...ranges]);
    for (const [actor, ranges] of incomingRanges) {
      mergedRanges.set(actor, this.normalizeRanges([...(mergedRanges.get(actor) ?? []), ...ranges]));
    }

    // A compacted tombstone suppresses delayed add-tags from stale replicas.
    for (const [key, tags] of mergedEntries) {
      for (const tag of [...tags]) {
        if (mergedRemoved.has(tag) || this.isInRanges(tag, mergedRanges)) tags.delete(tag);
      }
      if (tags.size === 0) mergedEntries.delete(key);
    }
    for (const tag of [...mergedRemoved]) if (this.isInRanges(tag, mergedRanges)) mergedRemoved.delete(tag);

    const rangeCount = [...mergedRanges.values()].reduce((sum, ranges) => sum + ranges.length, 0);
    const totalTags = mergedRemoved.size + rangeCount
      + [...mergedEntries.values()].reduce((sum, tags) => sum + tags.size, 0);
    if (mergedEntries.size > this.maxEntries) throw new RangeError("ORSet exceeds the configured element limit.");
    if (totalTags > this.maxTags) throw new RangeError("ORSet exceeds the configured tag limit.");

    let changed = canonicalJson([...mergedRemoved].sort()) !== canonicalJson([...this.removed].sort())
      || mergedEntries.size !== this.entries.size;
    for (const [actor, ranges] of mergedRanges) {
      if (canonicalJson(ranges) !== canonicalJson(this.removedRanges.get(actor) ?? [])) changed = true;
    }
    for (const actor of this.removedRanges.keys()) if (!mergedRanges.has(actor)) changed = true;
    for (const [key, tags] of mergedEntries) {
      const current = this.entries.get(key);
      if (!current || canonicalJson([...tags].sort()) !== canonicalJson([...current.tags].sort())) changed = true;
    }
    if (!changed) return false;

    const valuesByKey = new Map<string, T>();
    for (const [key, entry] of this.entries) valuesByKey.set(key, entry.value);
    for (const item of parsedEntries) valuesByKey.set(item.key, item.value);
    this.entries.clear();
    for (const [key, tags] of mergedEntries) {
      const value = valuesByKey.get(key);
      if (value === undefined && !valuesByKey.has(key)) throw new Error("ORSet merge invariant failed.");
      const entry = { value: cloneValue(value as T), tags: new Set<string>() };
      for (const tag of tags) {
        entry.tags.add(tag);
        const parsedTag = this.parseTag(tag);
        if (parsedTag.actor === this.actorId) this.sequence = Math.max(this.sequence, parsedTag.sequence);
      }
      this.entries.set(key, entry);
    }
    this.removed.clear();
    for (const tag of mergedRemoved) {
      this.removed.add(tag);
      const parsedTag = this.parseTag(tag);
      if (parsedTag.actor === this.actorId) this.sequence = Math.max(this.sequence, parsedTag.sequence);
    }
    this.removedRanges.clear();
    for (const [actor, ranges] of mergedRanges) {
      this.removedRanges.set(actor, ranges);
      if (actor === this.actorId) for (const range of ranges) this.sequence = Math.max(this.sequence, range.end);
    }
    return true;
  }

  /**
   * Compress stable remove-tags into actor sequence ranges.
   * The caller must only advance a watermark after every replica that may rejoin
   * has acknowledged observing all operations up to that actor sequence.
   */
  compact(stableVector: Record<string, number>): number {
    if (!isPlainObject(stableVector)) throw new TypeError("stableVector must be a plain object.");
    const vectorEntries = Object.entries(stableVector);
    if (vectorEntries.length > this.maxTags) throw new RangeError("Stable vector exceeds the configured actor limit.");
    const watermarks = new Map<string, number>();
    for (const [actor, sequence] of vectorEntries) {
      validActor(actor);
      if (!Number.isSafeInteger(sequence) || (sequence as number) < 0) {
        throw new TypeError("Stable vector entries must be non-negative safe integers.");
      }
      watermarks.set(actor, sequence as number);
    }

    let compacted = 0;
    const ranges = new Map<string, ORSetRemovedRange[]>();
    for (const [actor, existing] of this.removedRanges) ranges.set(actor, [...existing]);
    for (const tag of [...this.removed]) {
      const parsed = this.parseTag(tag);
      if (parsed.sequence > (watermarks.get(parsed.actor) ?? 0)) continue;
      ranges.set(parsed.actor, this.normalizeRanges([...(ranges.get(parsed.actor) ?? []), {
        start: parsed.sequence, end: parsed.sequence
      }]));
      this.removed.delete(tag);
      compacted++;
    }

    let droppedEntryTags = 0;
    for (const [key, entry] of this.entries) {
      for (const tag of [...entry.tags]) {
        if (this.isInRanges(tag, ranges)) { entry.tags.delete(tag); droppedEntryTags++; }
      }
      if (entry.tags.size === 0) this.entries.delete(key);
    }
    const before = canonicalJson([...this.removedRanges.entries()].sort(([a], [b]) => a.localeCompare(b)));
    const after = canonicalJson([...ranges.entries()].sort(([a], [b]) => a.localeCompare(b)));
    if (compacted === 0 && droppedEntryTags === 0 && before === after) return 0;
    this.removedRanges.clear();
    for (const [actor, actorRanges] of ranges) this.removedRanges.set(actor, actorRanges);
    this.onChange();
    return compacted;
  }

  exportState(): ORSetState<T> {
    return {
      entries: [...this.entries.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, entry]) => ({
          value: cloneValue(entry.value),
          tags: [...entry.tags].sort()
        })),
      removed: [...this.removed].sort(),
      removedRanges: Object.fromEntries([...this.removedRanges.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([actor, ranges]) => [actor, ranges.map(range => ({ ...range }))]))
    };
  }

  private parseTag(tag: string): { actor: string; sequence: number } {
    const match = tag.match(/^(.*)#([1-9][0-9]*)$/);
    if (!match) throw new TypeError("Invalid ORSet add tag.");
    const actor = match[1];
    const rawSequence = match[2];
    if (actor === undefined || rawSequence === undefined) throw new TypeError("Invalid ORSet add tag.");
    validActor(actor);
    const sequence = Number(rawSequence);
    if (!Number.isSafeInteger(sequence)) throw new TypeError("Invalid ORSet add tag sequence.");
    return { actor, sequence };
  }

  private isRemoved(tag: string): boolean {
    if (this.removed.has(tag)) return true;
    const parsed = this.parseTag(tag);
    return (this.removedRanges.get(parsed.actor) ?? []).some(range =>
      parsed.sequence >= range.start && parsed.sequence <= range.end
    );
  }

  private isInRanges(tag: string, ranges: Map<string, ORSetRemovedRange[]>): boolean {
    const parsed = this.parseTag(tag);
    return (ranges.get(parsed.actor) ?? []).some(range =>
      parsed.sequence >= range.start && parsed.sequence <= range.end
    );
  }

  private normalizeRanges(ranges: ORSetRemovedRange[]): ORSetRemovedRange[] {
    const sorted = ranges.map(range => ({ ...range })).sort((a, b) => a.start - b.start);
    const result: ORSetRemovedRange[] = [];
    for (const range of sorted) {
      const previous = result[result.length - 1];
      if (previous && range.start <= previous.end + 1) previous.end = Math.max(previous.end, range.end);
      else result.push(range);
    }
    return result;
  }

  private totalTags(): number {
    let count = this.removed.size;
    for (const ranges of this.removedRanges.values()) count += ranges.length;
    for (const entry of this.entries.values()) count += entry.tags.size;
    return count;
  }
}


export interface LwwRegisterState<T> {
  clock: number;
  actorId: string;
  value: T;
}

/** Logical-clock register with deterministic actor and canonical-value tie breaking. */
export class LwwRegister<T = unknown> {
  private state: LwwRegisterState<T> | undefined;
  constructor(readonly actorId: string, private readonly onChange: CrdtChangeListener = () => {}) {
    validActor(actorId);
  }
  get value(): T | undefined {
    return this.state ? cloneValue(this.state.value) : undefined;
  }
  set(value: T): void {
    const clock = (this.state?.clock ?? 0) + 1;
    if (!Number.isSafeInteger(clock)) throw new RangeError("Register clock exhausted.");
    this.state = { clock, actorId: this.actorId, value: cloneValue(value) };
    this.onChange();
  }
  exportState(): LwwRegisterState<T> | undefined {
    return this.state ? cloneValue(this.state) : undefined;
  }
  merge(input: unknown): boolean {
    if (!isPlainObject(input) || !Number.isSafeInteger(input.clock) || (input.clock as number) <= 0
      || typeof input.actorId !== "string") throw new TypeError("Invalid register state.");
    validActor(input.actorId);
    const next = { clock: input.clock as number, actorId: input.actorId, value: cloneValue(input.value) as T };
    const old = this.state;
    if (old && (next.clock < old.clock || (next.clock === old.clock &&
      (next.actorId < old.actorId || (next.actorId === old.actorId &&
      canonicalJson(next.value) <= canonicalJson(old.value)))))) return false;
    this.state = next;
    return true;
  }
}
