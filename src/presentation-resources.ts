import type { Disposable, RuntimeScope } from "./runtime.ts";

export interface PresentationResourcePort<Key extends string, Spec> {
  acquire(key: Key, spec: Spec): Disposable;
}

export interface PresentationResourcesOptions<Key extends string, Spec> {
  readonly scope: RuntimeScope;
  readonly port: PresentationResourcePort<Key, Spec>;
  /** Defaults to Object.is; supply value equality for recreated spec objects. */
  readonly equal?: (oldSpec: Spec, newSpec: Spec) => boolean;
  /** Transfer a failed final release to an existing host resource scope. */
  readonly onReleaseFailed?: (key: Key, handle: Disposable) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * Keeps *derived* visual entities, BGM, sustained particles etc. alive from an
 * expected key/spec set. It never touches the permanent board/anchor, game
 * snapshot or DecisionExecution. Minecraft creates/releases actual resources.
 */
export class PresentationResources<Key extends string, Spec> {
  readonly #items = new Map<Key, { spec: Spec; handle: Disposable; stale?: boolean; releasing?: boolean }>();
  readonly #options: PresentationResourcesOptions<Key, Spec>;
  #disposed = false;

  constructor(options: PresentationResourcesOptions<Key, Spec>) {
    this.#options = options;
    options.scope.use({ cancel: () => {
      this.#disposed = true;
      for (const key of [...this.#items.keys()]) this.invalidate(key);
    } });
  }

  get disposed(): boolean { return this.#disposed; }
  has(key: Key): boolean { return this.#items.has(key); }

  sync(desired: ReadonlyMap<Key, Spec> | Readonly<Record<Key, Spec>>): void {
    if (this.#disposed) return;
    const expected: ReadonlyMap<Key, Spec> = desired instanceof Map
      ? desired
      : new Map(Object.entries(desired) as [Key, Spec][]);
    for (const [key, item] of this.#items) {
      const spec = expected.get(key);
      const equal = this.#options.equal ?? Object.is;
      let same = false;
      try { same = expected.has(key) && equal(item.spec, spec as Spec); } catch (error) { this.#report(error); }
      if (item.stale || !same) this.invalidate(key);
    }
    for (const [key, spec] of expected) {
      if (this.#disposed) break;
      if (this.#items.has(key)) continue;
      try {
        const handle = this.#options.port.acquire(key, spec);
        if (this.#disposed) {
          // acquire() may reentrantly stop the session before it returns.
          // In that case the newly created native handle has no live owner.
          this.#items.set(key, { spec, handle, stale: true });
          this.invalidate(key);
          break;
        }
        this.#items.set(key, { spec, handle });
      } catch (error) { this.#report(error); }
    }
  }

  /** Release before forgetting ownership. A failed cancel is retried at sync. */
  invalidate(key: Key): void {
    const item = this.#items.get(key);
    if (!item || item.releasing) return;
    item.stale = true;
    item.releasing = true;
    try {
      item.handle.cancel();
      if (this.#items.get(key) === item) this.#items.delete(key);
    } catch (error) {
      this.#report(error);
      if (this.#disposed && this.#options.onReleaseFailed) {
        try { this.#options.onReleaseFailed(key, item.handle); this.#items.delete(key); }
        catch (transfer) { this.#report(transfer); }
      }
    }
    finally { item.releasing = false; }
  }

  /** Retry retained final releases without reacquiring or scheduling work. */
  retryRelease(): void { for (const key of [...this.#items.keys()]) this.invalidate(key); }

  #report(error: unknown): void {
    try { this.#options.onError?.(error); } catch { /* reporting cannot alter ownership */ }
  }
}
