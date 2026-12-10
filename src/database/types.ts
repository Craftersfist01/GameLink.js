export type DatabaseKey = IDBValidKey | string | number;

export interface DatabaseAdapter {
  get<T>(collection: string, key: DatabaseKey): Promise<T | undefined>;
  set<T>(collection: string, key: DatabaseKey, value: T): Promise<void>;
  delete(collection: string, key: DatabaseKey): Promise<void>;
  getAll<T>(collection: string): Promise<T[]>;
  clear(collection: string): Promise<void>;
  close(): void;
}

export interface DatabaseOptions {
  name?: string;
  version?: number;
  adapter?: "indexeddb" | "memory";
}