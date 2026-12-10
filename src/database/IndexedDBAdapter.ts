import type { DatabaseAdapter, DatabaseKey } from "./types";

export class IndexedDBAdapter implements DatabaseAdapter {
  private constructor(private readonly db: IDBDatabase) {}

  static async open(name: string, version = 1): Promise<IndexedDBAdapter> {
    if (typeof indexedDB === "undefined") {
      throw new Error("IndexedDB is not available in this environment.");
    }

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, version);
      request.onupgradeneeded = () => {
        // Collections are object stores. They are created lazily by the SDK
        // through a version upgrade in a future schema manager.
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("Could not open IndexedDB."));
      request.onblocked = () => reject(new Error("IndexedDB upgrade is blocked by another tab."));
    });

    return new IndexedDBAdapter(db);
  }

  private request<T>(storeName: string, mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    if (!this.db.objectStoreNames.contains(storeName)) {
      return Promise.reject(new Error(`Unknown collection "${storeName}". Create its schema before use.`));
    }
    return new Promise<T>((resolve, reject) => {
      const transaction = this.db.transaction(storeName, mode);
      const request = action(transaction.objectStore(storeName));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
      transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
    });
  }

  get<T>(collection: string, key: DatabaseKey): Promise<T | undefined> {
    return this.request<T | undefined>(collection, "readonly", store => store.get(key));
  }

  async set<T>(collection: string, key: DatabaseKey, value: T): Promise<void> {
    await this.request<IDBValidKey>(collection, "readwrite", store => store.put(value, key));
  }

  async delete(collection: string, key: DatabaseKey): Promise<void> {
    await this.request<undefined>(collection, "readwrite", store => store.delete(key));
  }

  getAll<T>(collection: string): Promise<T[]> {
    return this.request<T[]>(collection, "readonly", store => store.getAll());
  }

  async clear(collection: string): Promise<void> {
    await this.request<undefined>(collection, "readwrite", store => store.clear());
  }

  close(): void {
    this.db.close();
  }
}