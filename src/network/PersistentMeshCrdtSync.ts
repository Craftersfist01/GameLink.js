import { Database } from "../database/Database";
import { canonicalJson } from "./Crdt";
import { MeshCrdtSync } from "./MeshCrdtSync";
import type { MeshCrdtSnapshot, MeshCrdtSyncEvents, MeshCrdtSyncOptions } from "./MeshCrdtSync";
import type { Room } from "./Room";
import type { TransportRoom } from "./TransportRoom";

const DEFAULT_COLLECTION = "__gamelink_crdt_snapshots_v1";

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Database-backed persistence for multi-peer CRDT snapshots.
 * Open this wrapper before using the CRDTs; it owns the MeshCrdtSync instance.
 */
export class PersistentMeshCrdtSync {
  private readonly sync: MeshCrdtSync;
  private readonly key: string;
  private saveTail: Promise<void> = Promise.resolve();
  private closed = false;
  private finalSnapshot: MeshCrdtSnapshot | undefined;
  private closeTask: Promise<void> | undefined;

  private constructor(
    private readonly database: Database,
    room: Room | TransportRoom,
    options: MeshCrdtSyncOptions
  ) {
    this.key = canonicalJson([room.options.gameId, room.options.roomId]);
    this.sync = new MeshCrdtSync(room, {
      ...options,
      persistSnapshot: async snapshot => {
        await options.persistSnapshot?.(snapshot);
        if (!this.closed) await this.enqueueSave(this.sync.exportSnapshot());
      }
    });
  }

  /**
   * Load the game/room snapshot before returning the CRDT API.
   * Use a Database opened with the IndexedDB adapter for persistence across reloads.
   */
  static async open(
    room: Room | TransportRoom,
    database: Database,
    options: MeshCrdtSyncOptions = {}
  ): Promise<PersistentMeshCrdtSync> {
    const key = canonicalJson([room.options.gameId, room.options.roomId]);
    const saved = await database.get<unknown>(DEFAULT_COLLECTION, key);
    const durable = new PersistentMeshCrdtSync(database, room, {
      ...options, initialSnapshot: saved ?? options.initialSnapshot
    });

    try {
      await durable.flush();
      // Also synchronize peers that were already ready before this wrapper opened.
      await durable.sync.syncNow();
      return durable;
    } catch (error) {
      durable.sync.close();
      throw error;
    }
  }

  on<K extends keyof MeshCrdtSyncEvents>(
    event: K,
    listener: (payload: MeshCrdtSyncEvents[K]) => void
  ): () => void {
    this.assertOpen();
    if (event !== "synced") return this.sync.on(event, listener);

    // A snapshot is considered synced by this durable wrapper only after the
    // local database transaction has completed successfully.
    return this.sync.on("synced", payload => {
      void this.flush().then(
        () => { if (!this.closed) (listener as (value: MeshCrdtSyncEvents["synced"]) => void)(payload); }
      ).catch(error => {
        this.sync.events.emit("error", { error: toError(error) });
      });
    });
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

  /**
   * Merge a snapshot and wait until the merged state is committed to the local database.
   * This wrapper resolves only after the durable write succeeds.
   */
  async applySnapshot(snapshot: unknown): Promise<void> {
    this.assertOpen();
    this.sync.applySnapshot(snapshot);
    await this.flush();
  }

  /** Persist the latest snapshot and wait for all earlier queued writes to finish. */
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
  close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    if (!this.finalSnapshot) {
      this.finalSnapshot = this.sync.exportSnapshot();
      this.closed = true;
      this.sync.close();
    }
    const task = this.enqueueSave(this.finalSnapshot).then(() => {
      // Keep the resolved task so repeated close calls remain idempotent.
    }, error => {
      this.closeTask = undefined;
      throw error;
    });
    this.closeTask = task;
    return task;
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
