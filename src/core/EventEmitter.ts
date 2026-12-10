export type EventListener<T = unknown> = (payload: T) => void;

export class EventEmitter<Events extends object = Record<string, unknown>> {
  private readonly listeners = new Map<keyof Events, Set<EventListener<never>>>();

  on<K extends keyof Events>(event: K, listener: EventListener<Events[K]>): () => void {
    let bucket = this.listeners.get(event);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(event, bucket);
    }
    bucket.add(listener as EventListener<never>);
    return () => this.off(event, listener);
  }

  once<K extends keyof Events>(event: K, listener: EventListener<Events[K]>): () => void {
    let dispose: () => void = () => {};
    dispose = this.on(event, payload => {
      dispose();
      listener(payload);
    });
    return dispose;
  }

  off<K extends keyof Events>(event: K, listener: EventListener<Events[K]>): void {
    const bucket = this.listeners.get(event);
    bucket?.delete(listener as EventListener<never>);
    if (bucket?.size === 0) this.listeners.delete(event);
  }

  emit<K extends keyof Events>(event: K, payload: Events[K]): void {
    const bucket = this.listeners.get(event);
    if (!bucket) return;
    for (const listener of [...bucket]) {
      try {
        (listener as EventListener<Events[K]>)(payload);
      } catch (error) {
        queueMicrotask(() => { throw error; });
      }
    }
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }

  listenerCount<K extends keyof Events>(event: K): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}