import { IndexedDBAdapter } from "./IndexedDBAdapter";
import { MemoryAdapter } from "./MemoryAdapter";
import { Collection } from "./Collection";
import type { DatabaseAdapter, DatabaseKey, DatabaseOptions, DatabaseTransaction } from "./types";

export class Database {
  private constructor(private readonly adapter: DatabaseAdapter) {}

  static async open(options: DatabaseOptions = {}): Promise<Database> {
    const name = options.name ?? "gamelink";
    const adapter = options.adapter ?? (typeof indexedDB === "undefined" ? "memory" : "indexeddb");
    if (adapter === "memory") return new Database(new MemoryAdapter());
    if (adapter === "indexeddb") {
      return new Database(await IndexedDBAdapter.open(name, options.version ?? 2, options));
    }
    if (typeof adapter === "object" && adapter !== null) return new Database(adapter);
    throw new TypeError(`Unsupported database adapter: ${String(adapter)}`);
  }

  collection<T = unknown>(name: string): Collection<T> {
    return new Collection<T>(name, this.adapter);
  }

  get<T>(collection: string, key: DatabaseKey): Promise<T | undefined> {
    return this.adapter.get<T>(collection, key);
  }

  getByIndex<T>(collection: string, field: string, value: IDBValidKey): Promise<T[]> {
    return this.adapter.getByIndex<T>(collection, field, value);
  }

  set<T>(collection: string, key: DatabaseKey, value: T): Promise<void> {
    return this.adapter.set(collection, key, value);
  }

  delete(collection: string, key: DatabaseKey): Promise<void> {
    return this.adapter.delete(collection, key);
  }

  getAll<T>(collection: string): Promise<T[]> {
    return this.adapter.getAll<T>(collection);
  }

  clear(collection: string): Promise<void> {
    return this.adapter.clear(collection);
  }

  /**
   * Run a group of reads/writes atomically.
   * In IndexedDB, await only operations on the supplied transaction inside the callback.
   */
  transaction<T>(
    collections: string[],
    callback: (transaction: DatabaseTransaction) => T | Promise<T>
  ): Promise<T> {
    return this.adapter.transaction(collections, callback);
  }

  close(): void {
    this.adapter.close();
  }
}