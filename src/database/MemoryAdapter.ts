import type { DatabaseAdapter, DatabaseKey, DatabaseTransaction } from "./types";

function readPath(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, part) => {
    if (typeof current !== "object" || current === null) return undefined;
    return (current as Record<string, unknown>)[part];
  }, value);
}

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

  async getByIndex<T>(collection: string, field: string, value: IDBValidKey): Promise<T[]> {
    return [...this.collection(collection).values()]
      .filter(record => readPath(record, field) === value)
      .map(record => structuredClone(record)) as T[];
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

  async transaction<T>(
    collectionNames: string[],
    callback: (transaction: DatabaseTransaction) => T | Promise<T>
  ): Promise<T> {
    if (collectionNames.length === 0 || collectionNames.some(name => !name.trim())) {
      throw new TypeError("A transaction requires at least one non-empty collection name.");
    }
    const allowed = new Set(collectionNames);
    const staged = new Map<string, Map<DatabaseKey, unknown>>();
    for (const name of allowed) {
      staged.set(name, new Map(
        [...this.collection(name)].map(([key, value]) => [key, structuredClone(value)])
      ));
    }
    const getCollection = (name: string): Map<DatabaseKey, unknown> => {
      if (!allowed.has(name)) throw new Error(`Collection "${name}" is outside this transaction scope.`);
      return staged.get(name)!;
    };
    const api: DatabaseTransaction = {
      get: async <V>(collection: string, key: DatabaseKey) =>
        structuredClone(getCollection(collection).get(key)) as V | undefined,
      set: async <V>(collection: string, key: DatabaseKey, value: V) => {
        getCollection(collection).set(key, structuredClone(value));
      },
      delete: async (collection: string, key: DatabaseKey) => {
        getCollection(collection).delete(key);
      },
      getAll: async <V>(collection: string) =>
        [...getCollection(collection).values()].map(value => structuredClone(value)) as V[],
      clear: async (collection: string) => {
        getCollection(collection).clear();
      }
    };

    const result = await callback(api);
    for (const [name, values] of staged) this.collections.set(name, values);
    return result;
  }

  close(): void {
    this.collections.clear();
  }
}
