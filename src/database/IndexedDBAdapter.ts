import type { DatabaseAdapter, DatabaseKey } from "./types";

interface StoredRecord<T = unknown> {
  id: [string, DatabaseKey];
  collection: string;
  value: T;
}

/**
 * IndexedDB adapter backed by one object store. Collections are logical
 * partitions, so adding a collection never requires an IndexedDB version bump.
 */
export class IndexedDBAdapter implements DatabaseAdapter {
  private static readonly STORE = "records";

  private constructor(private readonly db: IDBDatabase) {}

  static async open(name: string, version = 1): Promise<IndexedDBAdapter> {
    if (typeof indexedDB === "undefined") {
      throw new Error("IndexedDB is not available in this environment.");
    }

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, version);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(IndexedDBAdapter.STORE)) {
          database.createObjectStore(IndexedDBAdapter.STORE, { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("Could not open IndexedDB."));
      request.onblocked = () => reject(new Error("IndexedDB upgrade is blocked by another tab."));
    });

    return new IndexedDBAdapter(db);
  }

  private run<T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const transaction = this.db.transaction(IndexedDBAdapter.STORE, mode);
      const request = action(transaction.objectStore(IndexedDBAdapter.STORE));
      let result: T | undefined;
      let requestFailed = false;

      request.onsuccess = () => { result = request.result; };
      request.onerror = () => {
        requestFailed = true;
        reject(request.error ?? new Error("IndexedDB request failed."));
      };
      transaction.oncomplete = () => {
        if (!requestFailed) resolve(result as T);
      };
      transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed."));
      transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
    });
  }

  async get<T>(collection: string, key: DatabaseKey): Promise<T | undefined> {
    const record = await this.run<StoredRecord<T> | undefined>(
      "readonly",
      store => store.get([collection, key])
    );
    return record?.value;
  }

  async set<T>(collection: string, key: DatabaseKey, value: T): Promise<void> {
    await this.run<IDBValidKey>("readwrite", store =>
      store.put({ id: [collection, key], collection, value } satisfies StoredRecord<T>)
    );
  }

  async delete(collection: string, key: DatabaseKey): Promise<void> {
    await this.run<undefined>("readwrite", store => store.delete([collection, key]));
  }

  async getAll<T>(collection: string): Promise<T[]> {
    const records = await this.run<StoredRecord<T>[]>("readonly", store => store.getAll());
    return records.filter(record => record.collection === collection).map(record => record.value);
  }

  async clear(collection: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const transaction = this.db.transaction(IndexedDBAdapter.STORE, "readwrite");
      const store = transaction.objectStore(IndexedDBAdapter.STORE);
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value as StoredRecord;
        if (record.collection === collection) cursor.delete();
        cursor.continue();
      };
      request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed."));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed."));
      transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
    });
  }

  close(): void {
    this.db.close();
  }
}