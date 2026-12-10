import { Database } from "../database/Database";
import { EventEmitter } from "../core/EventEmitter";
import { canonicalJson } from "./Crdt";
import { MeshCrdtSync } from "./MeshCrdtSync";
import type { MeshCrdtSnapshot, MeshCrdtSyncEvents, MeshCrdtSyncOptions } from "./MeshCrdtSync";
import type { Room } from "./Room";

const DEFAULT_COLLECTION = "__gamelink_crdt_snapshots_v1";

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Adds IndexedDB/database-backed snapshot persistence to MeshCrdtSync.
 *
 * Open this wrapper with PersistentMeshCrdtSync.open() before using its CRDTs.
 * The wrapper owns the MeshCrdtSync instance and closes its listeners on close().
 */
export class PersistentMeshCrdtSync {
  private readonly sync: MeshCrdtSync;
  private readonly key: string;
  private readonly unsubscribe: () => void;
  private saveTail: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly database: Database,
    room: Room,
    options: MeshCrdtSyncOptions
  ) {
    this.key = canonicalJson([room.options.gameId, room.options.roomId]);
    this.sync = new MeshCrdtSync(room, options);
    this.unsubscribe = this.sync.on("change", () => this.scheduleSave());
  }

  /**
   * Load the room snapshot before exposing the CRDT API.
   * Use a Database opened with the IndexedDB adapter for persistence across reloads.
   */
  static async open(
    room: Room,
    database: Database,
    options: MeshCrdtSyncOptions = {}
  ): Promise<PersistentMeshCrdtSync> {
    const key = canonicalJson([room.options.gameId, room.options.roomId]);
    const saved = await database.get<unknown>(DEFAULT_COLLECTION, key);
    const durable = new PersistentMeshCrdtSync(database, room, options);

    try {
      if (saved !== undefined) durable.sync.applySnapshot(saved);
      await durable.flush();
      return durable;
    } catch (error) {
      durable.unsubscribe();
      durable.sync.close();
      throw error;
    }
  }

  on<K extends keyof MeshCrdtSyncEvents>(
    event: K,
    listener: (payload: MeshCrdtSyncEvents[K]) => void
  ): () => void {
    this.assertOpen();
    return this.sync.on(event, listener);
  }

  counter(name: string) {
    this.assertOpen();
    return this.sync.counter(name);
  }

  set<T = unknown>(name: string) {
    this.assertOpen();
    return this.sync.set<T>(name);
  }

  exportSnapshot(): MeshCrdtSnapshot {
    this.assertOpen();
    return this.sync.exportSnapshot();
  }

  applySnapshot(snapshot: unknown): void {
    this.assertOpen();
    this.sync.applySnapshot(snapshot);
    this.scheduleSave();
  }

  /** Persist the latest snapshot and wait for all earlier writes to finish. */
  async flush(): Promise<void> {
    this.assertOpen();
    await this.enqueueSave(this.sync.exportSnapshot());
  }

  /** Persist local state before broadcasting it to connected peers. */
  async syncNow(): Promise<void> {
    await this.flush();
    await this.sync.syncNow();
  }

  /**
   * Stop synchronization and persist a final snapshot.
   * The Room and its PeerConnections are not closed.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    const finalSnapshot = this.sync.exportSnapshot();
    this.unsubscribe();
    this.sync.close();
    this.closed = true;
    await this.enqueueSave(finalSnapshot);
  }

  private scheduleSave(): void {
    if (this.closed) return;
    let snapshot: MeshCrdtSnapshot;
    try {
      snapshot = this.sync.exportSnapshot();
    } catch (error) {
      this.sync.events.emit("error", { error: toError(error) });
      return;
    }
    void this.enqueueSave(snapshot).catch(error => {
      this.sync.events.emit("error", { error: toError(error) });
    });
  }

  private enqueueSave(snapshot: MeshCrdtSnapshot): Promise<void> {
    const write = this.saveTail.catch(() => undefined).then(() =>
      this.database.set(DEFAULT_COLLECTION, this.key, snapshot)
    );
    this.saveTail = write;
    return write;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("PersistentMeshCrdtSync has been closed.");
  }
}
