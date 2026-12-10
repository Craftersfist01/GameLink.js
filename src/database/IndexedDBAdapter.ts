import type { DatabaseAdapter, DatabaseKey, DatabaseMigration, DatabaseOptions, DatabaseTransaction } from "./types";

interface StoredRecord<T = unknown> {
  id: [string, DatabaseKey];
  collection: string;
  value: T;
}

function indexName(collection: string, field: string): string {
  return `gamelink:${collection}:${field}`;
}

function validateIndexDefinitions(indexes: DatabaseOptions["indexes"]): void {
  for (const [collection, fields] of Object.entries(indexes ?? {})) {
    if (!collection.trim()) throw new TypeError("IndexedDB index collection names must not be empty.");
    for (const field of fields) {
      if (!field.trim() || field.split(".").some(part => !/^[A-Za-z_$][\w$]*$/.test(part))) {
        throw new TypeError(`Invalid IndexedDB index field path: ${field}`);
      }
    }
  }
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

/**
 * IndexedDB adapter backed by one object store. Compound indexes partition
 * indexed values by logical collection while preserving the original v1 store.
 */
export class IndexedDBAdapter implements DatabaseAdapter {
  private static readonly STORE = "records";

  private constructor(private readonly db: IDBDatabase) {}

  static async open(
    name: string,
    version = 2,
    options: Pick<DatabaseOptions, "indexes" | "migrations"> = {}
  ): Promise<IndexedDBAdapter> {
    if (typeof indexedDB === "undefined") {
      throw new Error("IndexedDB is not available in this environment.");
    }
    if (!Number.isSafeInteger(version) || version <= 0) {
      throw new RangeError("IndexedDB version must be a positive safe integer.");
    }
    validateIndexDefinitions(options.indexes);

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, version);
      request.onupgradeneeded = event => {
        const database = request.result;
        const transaction = request.transaction;
        if (!transaction) {
          reject(new Error("IndexedDB upgrade transaction is unavailable."));
          return;
        }
        let store: IDBObjectStore;
        if (!database.objectStoreNames.contains(IndexedDBAdapter.STORE)) {
          store = database.createObjectStore(IndexedDBAdapter.STORE, { keyPath: "id" });
          store.createIndex("gamelink:collection", "collection", { unique: false });
        } else {
          store = transaction.objectStore(IndexedDBAdapter.STORE);
          if (!store.indexNames.contains("gamelink:collection")) {
            store.createIndex("gamelink:collection", "collection", { unique: false });
          }
        }

        for (const [collection, fields] of Object.entries(options.indexes ?? {})) {
          for (const field of fields) {
            const name = indexName(collection, field);
            if (!store.indexNames.contains(name)) {
              store.createIndex(name, ["collection", `value.${field}`], { unique: false });
            }
          }
        }

        const oldVersion = event.oldVersion;
        const migrations = options.migrations ?? {};
        for (let targetVersion = oldVersion + 1; targetVersion <= version; targetVersion += 1) {
          const migration = migrations[targetVersion];
          if (migration) migration(database, transaction);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("Could not open IndexedDB."));
      request.onblocked = () => reject(new Error("IndexedDB upgrade is blocked by another tab."));
    });

    db.onversionchange = () => db.close();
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
    const record = await this.run<StoredRecord<T> | undefined>("readonly", store => store.get([collection, key]));
    return record?.value;
  }

  async getByIndex<T>(collection: string, field: string, value: IDBValidKey): Promise<T[]> {
    const name = indexName(collection, field);
    const records = await this.run<StoredRecord<T>[]>("readonly", store =>
      store.index(name).getAll(IDBKeyRange.only([collection, value]))
    );
    return records.map(record => record.value);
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
    const records = await this.run<StoredRecord<T>[]>("readonly", store =>
      store.index("gamelink:collection").getAll(collection)
    );
    return records.map(record => record.value);
  }

  async clear(collection: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const transaction = this.db.transaction(IndexedDBAdapter.STORE, "readwrite");
      const store = transaction.objectStore(IndexedDBAdapter.STORE);
      const request = store.index("gamelink:collection").openCursor(collection);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        cursor.delete();
        cursor.continue();
      };
      request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed."));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed."));
      transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
    });
  }

  transaction<T>(
    collections: string[],
    callback: (transaction: DatabaseTransaction) => T | Promise<T>
  ): Promise<T> {
    if (collections.length === 0 || collections.some(name => !name.trim())) {
      return Promise.reject(new TypeError("A transaction requires at least one non-empty collection name."));
    }
    const allowed = new Set(collections);
    const transaction = this.db.transaction(IndexedDBAdapter.STORE, "readwrite");
    const store = transaction.objectStore(IndexedDBAdapter.STORE);
    const assertCollection = (name: string): void => {
      if (!allowed.has(name)) throw new Error(`Collection "${name}" is outside this transaction scope.`);
    };
    const api: DatabaseTransaction = {
      get: async <V>(collection: string, key: DatabaseKey): Promise<V | undefined> => {
        assertCollection(collection);
        const record = await requestResult(store.get([collection, key])) as StoredRecord<V> | undefined;
        return record?.value;
      },
      set: async <V>(collection: string, key: DatabaseKey, value: V): Promise<void> => {
        assertCollection(collection);
        await requestResult(store.put({ id: [collection, key], collection, value } satisfies StoredRecord<V>));
      },
      delete: async (collection: string, key: DatabaseKey): Promise<void> => {
        assertCollection(collection);
        await requestResult(store.delete([collection, key]));
      },
      getAll: async <V>(collection: string): Promise<V[]> => {
        assertCollection(collection);
        const records = await requestResult(store.index("gamelink:collection").getAll(collection)) as StoredRecord<V>[];
        return records.map(record => record.value);
      },
      clear: async (collection: string): Promise<void> => {
        assertCollection(collection);
        await new Promise<void>((resolve, reject) => {
          const request = store.index("gamelink:collection").openCursor(collection);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            cursor.delete();
            cursor.continue();
          };
          request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed."));
          request.addEventListener("success", () => {
            if (request.result === null) resolve();
          }, { once: true });
        });
      }
    };

    return new Promise<T>((resolve, reject) => {
      let callbackDone = false;
      let transactionDone = false;
      let callbackValue: T;
      let settled = false;
      const finish = (): void => {
        if (!settled && callbackDone && transactionDone) {
          settled = true;
          resolve(callbackValue);
        }
      };
      transaction.oncomplete = () => {
        transactionDone = true;
        finish();
      };
      transaction.onerror = () => {
        if (!settled) {
          settled = true;
          reject(transaction.error ?? new Error("IndexedDB transaction failed."));
        }
      };
      transaction.onabort = () => {
        if (!settled) {
          settled = true;
          reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
        }
      };

      Promise.resolve().then(() => callback(api)).then(value => {
        callbackValue = value;
        callbackDone = true;
        finish();
      }).catch(error => {
        try { transaction.abort(); } catch { /* The transaction may already have completed. */ }
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
    });
  }

  close(): void {
    this.db.close();
  }
}
