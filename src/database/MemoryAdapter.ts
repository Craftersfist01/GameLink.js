import type { DatabaseAdapter, DatabaseKey } from "./types";

export class MemoryAdapter implements DatabaseAdapter {
  private readonly collections = new Map<string, Map<DatabaseKey, unknown>>();

  private collection(name: string): Map<DatabaseKey, unknown> {
    let values = this.collections.get(name);
    if (!values) {
      values = new Map();
      this.collections.set(name, values);
    }
    return values;
  }

  async get<T>(collection: string, key: DatabaseKey): Promise<T | undefined> {
    return structuredClone(this.collection(collection).get(key)) as T | undefined;
  }

  async set<T>(collection: string, key: DatabaseKey, value: T): Promise<void> {
    this.collection(collection).set(key, structuredClone(value));
  }

  async delete(collection: string, key: DatabaseKey): Promise<void> {
    this.collection(collection).delete(key);
  }

  async getAll<T>(collection: string): Promise<T[]> {
    return [...this.collection(collection).values()].map(value => structuredClone(value)) as T[];
  }

  async clear(collection: string): Promise<void> {
    this.collection(collection).clear();
  }

  close(): void {
    this.collections.clear();
  }
}