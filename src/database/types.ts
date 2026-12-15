export type DatabaseKey = IDBValidKey | string | number;

export interface DatabaseTransaction {
  get<T>(collection: string, key: DatabaseKey): Promise<T | undefined>;
  set<T>(collection: string, key: DatabaseKey, value: T): Promise<void>;
  delete(collection: string, key: DatabaseKey): Promise<void>;
  getAll<T>(collection: string): Promise<T[]>;
  clear(collection: string): Promise<void>;
}

export interface DatabaseAdapter {
  get<T>(collection: string, key: DatabaseKey): Promise<T | undefined>;
  getByIndex<T>(collection: string, field: string, value: IDBValidKey): Promise<T[]>;
  set<T>(collection: string, key: DatabaseKey, value: T): Promise<void>;
  delete(collection: string, key: DatabaseKey): Promise<void>;
  getAll<T>(collection: string): Promise<T[]>;
  clear(collection: string): Promise<void>;
  transaction<T>(
    collections: string[],
    callback: (transaction: DatabaseTransaction) => T | Promise<T>
  ): Promise<T>;
  close(): void;
}

export type DatabaseMigration = (database: IDBDatabase, transaction: IDBTransaction) => void;

export interface DatabaseOptions {
  name?: string;
  /** IndexedDB schema version. Increase it when adding/removing indexes or running a migration. */
  version?: number;
  /** Built-in adapter name or a custom adapter implementing the complete database contract. */
  adapter?: "indexeddb" | "memory" | DatabaseAdapter;
  /** Indexed fields by collection. Each field is a dot-separated path inside the stored value. */
  indexes?: Record<string, string[]>;
  /** Synchronous IndexedDB upgrade steps, keyed by the target version. */
  migrations?: Record<number, DatabaseMigration>;
}