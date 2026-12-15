import { detectCapabilities } from "../core/ModuleRegistry";
import { IndexedDBAdapter } from "../database/IndexedDBAdapter";
import type { DatabaseOptions } from "../database/types";
import type {
  PlatformAdapter,
  PlatformClockAdapter,
  PlatformCryptoAdapter,
  PlatformRandomAdapter,
  PlatformStorageAdapter
} from "../core/PlatformAdapter";

export interface BrowserPlatformAdapterOptions {
  /** IndexedDB database name used by the adapter's isolated key-value store. */
  storageDatabaseName?: string;
  /** Logical namespace. clear() only removes keys in this namespace. */
  storageNamespace?: string;
  /** Disable the optional namespaced key-value store while retaining the collection database. */
  storage?: boolean;
  /** Disable the built-in GameLink collection database adapter. */
  database?: boolean;
}

interface StoredValue {
  key: string;
  value: unknown;
}

class BrowserIndexedDBStorage implements PlatformStorageAdapter {
  private databasePromise: Promise<IDBDatabase> | undefined;
  private closed = false;
  private readonly prefix: string;

  constructor(
    private readonly databaseName: string,
    namespace: string
  ) {
    if (!namespace.trim()) throw new TypeError("Browser storage namespace must not be empty.");
    this.prefix = `${namespace}:`;
  }

  async get<T>(key: string): Promise<T | undefined> {
    const record = await this.run<StoredValue | undefined>("readonly", store => store.get(this.key(key)));
    return record?.value as T | undefined;
  }

  async set<T>(key: string, value: T): Promise<void> {
    await this.run<IDBValidKey>("readwrite", store => store.put({ key: this.key(key), value } satisfies StoredValue));
  }

  async delete(key: string): Promise<void> {
    await this.run<undefined>("readwrite", store => store.delete(this.key(key)));
  }

  async clear(): Promise<void> {
    const database = await this.database();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction("entries", "readwrite");
      const request = transaction.objectStore("entries").openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (typeof cursor.key === "string" && cursor.key.startsWith(this.prefix)) cursor.delete();
        cursor.continue();
      };
      request.onerror = () => reject(request.error ?? new Error("Browser storage cursor failed."));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("Browser storage transaction failed."));
      transaction.onabort = () => reject(transaction.error ?? new Error("Browser storage transaction aborted."));
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending = this.databasePromise;
    if (!pending) return;
    try {
      (await pending).close();
    } finally {
      this.databasePromise = undefined;
    }
  }

  private key(key: string): string {
    if (typeof key !== "string" || !key.trim()) throw new TypeError("Storage keys must be non-empty strings.");
    return `${this.prefix}${key}`;
  }

  private async database(): Promise<IDBDatabase> {
    if (this.closed) throw new Error("Browser storage adapter is closed.");
    if (!this.databasePromise) {
      if (typeof globalThis.indexedDB === "undefined") {
        throw new Error("IndexedDB is unavailable; browser storage cannot be opened.");
      }
      this.databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
        const request = globalThis.indexedDB.open(this.databaseName, 1);
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains("entries")) {
            request.result.createObjectStore("entries", { keyPath: "key" });
          }
        };
        request.onsuccess = () => {
          const database = request.result;
          database.onversionchange = () => database.close();
          resolve(database);
        };
        request.onerror = () => reject(request.error ?? new Error("Could not open browser storage."));
        request.onblocked = () => reject(new Error("Browser storage upgrade is blocked by another tab."));
      }).catch(error => {
        this.databasePromise = undefined;
        throw error;
      });
    }
    return this.databasePromise;
  }

  private async run<T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> {
    const database = await this.database();
    return new Promise<T>((resolve, reject) => {
      const transaction = database.transaction("entries", mode);
      let result: T;
      const request = action(transaction.objectStore("entries"));
      request.onsuccess = () => { result = request.result; };
      request.onerror = () => reject(request.error ?? new Error("Browser storage request failed."));
      transaction.oncomplete = () => resolve(result!);
      transaction.onerror = () => reject(transaction.error ?? new Error("Browser storage transaction failed."));
      transaction.onabort = () => reject(transaction.error ?? new Error("Browser storage transaction aborted."));
    });
  }
}

function createClock(): PlatformClockAdapter {
  if (typeof globalThis.performance?.now !== "function") {
    throw new Error("A monotonic performance.now() clock is required in browser runtimes.");
  }
  return {
    now: () => globalThis.performance.now(),
    setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>)
  };
}

function createRandom(): PlatformRandomAdapter {
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new Error("Web Crypto secure randomness is unavailable in this browser context.");
  }
  return {
    bytes(length: number): Uint8Array {
      if (!Number.isSafeInteger(length) || length <= 0) {
        throw new RangeError("Random byte length must be a positive safe integer.");
      }
      const result = new Uint8Array(length);
      // Web Crypto limits a single getRandomValues call to 65,536 bytes.
      for (let offset = 0; offset < result.length; offset += 65_536) {
        globalThis.crypto.getRandomValues(result.subarray(offset, Math.min(offset + 65_536, result.length)));
      }
      return result;
    }
  };
}

function signingAlgorithm(key: CryptoKey): AlgorithmIdentifier | EcdsaParams | RsaPssParams {
  switch (key.algorithm.name) {
    case "ECDSA":
      return { name: "ECDSA", hash: "SHA-256" };
    case "RSA-PSS":
      return { name: "RSA-PSS", saltLength: 32 };
    default:
      return { name: key.algorithm.name };
  }
}

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(data.byteLength);
  new Uint8Array(buffer).set(data);
  return buffer;
}

function createCrypto(): PlatformCryptoAdapter | undefined {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return undefined;
  return {
    async digest(data, algorithm = "SHA-256") {
      return new Uint8Array(await subtle.digest(algorithm, toArrayBuffer(data)));
    },
    async sign(data, privateKey) {
      const key = privateKey as CryptoKey;
      return new Uint8Array(await subtle.sign(signingAlgorithm(key), key, toArrayBuffer(data)));
    },
    async verify(data, signature, publicKey) {
      const key = publicKey as CryptoKey;
      return subtle.verify(signingAlgorithm(key), key, toArrayBuffer(signature), toArrayBuffer(data));
    }
  };
}

/**
 * Creates the built-in browser/worker adapter. It uses only native platform APIs;
 * it does not create a server or silently substitute insecure randomness.
 */
export function createBrowserPlatformAdapter(
  options: BrowserPlatformAdapterOptions = {}
): PlatformAdapter {
  const capabilities = detectCapabilities();
  if (capabilities.runtime !== "browser" && capabilities.runtime !== "worker") {
    throw new Error("createBrowserPlatformAdapter() can only run in a browser or worker runtime.");
  }

  const indexedDBAvailable = capabilities.features.indexedDB;
  const storageAvailable = options.storage !== false && indexedDBAvailable;
  const databaseAvailable = options.database !== false && indexedDBAvailable;
  const crypto = createCrypto();
  const adapter: PlatformAdapter = {
    id: capabilities.runtime,
    runtime: capabilities.runtime,
    capabilities,
    clock: createClock(),
    random: createRandom(),
    ...(databaseAvailable ? {
      createDatabaseAdapter: (databaseOptions: DatabaseOptions) => IndexedDBAdapter.open(
        databaseOptions.name ?? "gamelink",
        databaseOptions.version ?? 2,
        databaseOptions
      )
    } : {}),
    ...(storageAvailable ? {
      storage: new BrowserIndexedDBStorage(
        options.storageDatabaseName ?? "gamelink-platform",
        options.storageNamespace ?? "default"
      )
    } : {}),
    ...(crypto ? { crypto } : {})
  };
  return adapter;
}
