import type { DatabaseAdapter, DatabaseKey } from "./types";

/**
 * A typed view over one logical database collection.
 * The collection does not own the adapter and must not be closed separately.
 */
export class Collection<T = unknown> {
  constructor(
    readonly name: string,
    private readonly adapter: DatabaseAdapter
  ) {
    if (!name.trim()) throw new TypeError("Collection name must not be empty.");
  }

  get(key: DatabaseKey): Promise<T | undefined> {
    return this.adapter.get<T>(this.name, key);
  }

  /** Query records by an IndexedDB index configured for this collection. */
  getByIndex<K extends IDBValidKey>(field: string, value: K): Promise<T[]> {
    return this.adapter.getByIndex<T>(this.name, field, value);
  }

  set(key: DatabaseKey, value: T): Promise<void> {
    return this.adapter.set(this.name, key, value);
  }

  delete(key: DatabaseKey): Promise<void> {
    return this.adapter.delete(this.name, key);
  }

  getAll(): Promise<T[]> {
    return this.adapter.getAll<T>(this.name);
  }

  clear(): Promise<void> {
    return this.adapter.clear(this.name);
  }
}