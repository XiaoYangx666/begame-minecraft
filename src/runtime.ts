/** Cancelable handle for one scheduled callback or owned resource. */
export interface Disposable {
  cancel(): void;
}

const NOOP = (): void => { /* cycle-breaker */ };

/** A committed, read-only source; polling never owns or copies its state. */
export interface RuntimeSource<State> {
  readonly state: State;
  onCommitted(listener: () => void): () => void;
}
export interface RuntimePollOptions<State> {
  readonly source: RuntimeSource<State>;
  readonly ticks: number;
  /** Cheap, synchronous demand derived from source state (not a native probe). */
  readonly active: (state: State) => boolean;
  readonly run: (state: State) => void;
  /** Reconcile obsolete output; retry keeps the interval alive until cleanup succeeds. */
  readonly clear?: () => "done" | "retry";
  readonly onError?: (error: unknown) => void;
}

/**
 * Minimal time source. Production binds it to real ticks; tests bind a fake
 * clock so nothing ever waits in real time.
 */
export interface Clock {
  now(): number;
  schedule(delay: number, callback: () => void): Disposable;
  /**
   * Repeat a callback every `ticks` from the platform timer table. Optional so
   * minimal test clocks keep working; `RuntimeScope.interval` falls back to a
   * self-rescheduling `schedule` chain with the same cadence and lifetime.
   * The callback must stay short: a fire that blocks past `ticks` delays every
   * other callback in the same tick instead of drifting like one-shot chains.
   */
  interval?(ticks: number, callback: () => void): Disposable;
}

/** Platform-owned work budgeting. Must queue, never step the generator inline. */
export interface JobScheduler {
  runJob(generator: Generator<void, void, void>): Disposable;
}

export interface JobOptions<Result> {
  readonly onComplete?: (result: Result) => void;
  readonly onError?: (error: unknown) => void;
}

/** Like BEGame Runner: cancellation resolves immediately; computation errors reject. */
export interface JobHandle<Result> extends Disposable {
  readonly promise: Promise<Result | undefined>;
}

/**
 * Owner of scheduled runtime resources. Disposing the scope cancels every task
 * AND every resource handed to `use()` (e.g. an event subscription), so a
 * stopped runtime is fully dead: nothing can fire, and no owner-held resource
 * keeps observing the game. This is the only "runtime ownership" primitive in
 * the prototype.
 */
export interface RuntimeResourceStats {
  readonly scopes: number;
  readonly subscriptions: number;
  readonly timers: number;
  readonly jobs: number;
  readonly disposables: number;
}

export class RuntimeScope {
  readonly #clock: Clock;
  readonly #jobs: JobScheduler | undefined;
  readonly #jobHandles = new Set<Disposable>();
  readonly #tasks = new Set<Disposable>();
  readonly #owned = new Set<Disposable>();
  readonly #children = new Set<RuntimeScope>();
  #parent: RuntimeScope | undefined;
  #onDispose: (() => void) | undefined;
  #disposed = false;
  #subscriptions = 0;
  #onError: ((error: unknown) => void) | undefined;

  /** onDispose runs once, before descendants and resources are released. */
  constructor(clock: Clock, jobs?: JobScheduler, onDispose?: () => void, onError?: (error: unknown) => void) {
    this.#onError = onError;
    this.#clock = clock;
    this.#onDispose = onDispose;
    this.#jobs = jobs ?? ("runJob" in clock && typeof clock.runJob === "function" ? clock as Clock & JobScheduler : undefined);
  }

  get disposed(): boolean {
    return this.#disposed || (this.#parent?.disposed ?? false);
  }

  /** Recursive development diagnostics, including resources that pending does not count. */
  get stats(): RuntimeResourceStats {
    const counts = { scopes: this.#disposed ? 0 : 1, subscriptions: this.#subscriptions,
      timers: this.#tasks.size, jobs: this.#jobHandles.size, disposables: this.#owned.size - this.#subscriptions };
    for (const child of this.#children) {
      const nested = child.stats;
      for (const key of Object.keys(counts) as (keyof RuntimeResourceStats)[]) counts[key] += nested[key];
    }
    return Object.freeze(counts);
  }

  #invoke<Result>(callback: () => Result): Result | undefined {
    if (this.disposed) return undefined;
    try { return callback(); }
    catch (error) { if (!this.#onError) throw error; this.#onError(error); }
  }

  /** Number of live scheduled callbacks and jobs owned by this scope. */
  get pending(): number {
    return this.#tasks.size + this.#jobHandles.size + [...this.#children].reduce((sum, child) => sum + child.pending, 0);
  }

  /**
   * Structural ownership: every descendant dies when its parent dies.
   * The optional exit hook invalidates the owner's runtime identity before
   * releasing resources. Explicit and parent-driven disposal use this same hook.
   * It runs once; a throwing hook does not interrupt resource release.
   */
  child(onDispose?: () => void, onError = this.#onError): RuntimeScope {
    if (this.disposed) throw new Error("Cannot create a child in a disposed RuntimeScope");
    const child = new RuntimeScope(this.#clock, this.#jobs, onDispose, onError);
    child.#parent = this;
    this.#children.add(child);
    return child;
  }

  /** Bind an external continuation to this lifetime (including Promise callbacks). */
  guard<Args extends unknown[], Result>(callback: (...args: Args) => Result): (...args: Args) => Result | undefined {
    return (...args) => this.#invoke(() => callback(...args));
  }

  /** Subscribe and own both unsubscription and suppression of late deliveries. */
  subscribe<Args extends unknown[]>(source: (listener: (...args: Args) => void) => Disposable | (() => void), listener: (...args: Args) => void): Disposable {
    if (this.disposed) throw new Error("Cannot subscribe in a disposed RuntimeScope");
    let active = true;
    const subscription = source((...args) => { if (active) this.#invoke(() => listener(...args)); });
    this.#subscriptions++;
    return this.use({ cancel: () => {
      if (!active) return;
      active = false; this.#subscriptions--;
      if (typeof subscription === "function") subscription(); else subscription.cancel();
    } });
  }

  /** Queue on the platform job runner; retain result/error/closure ownership here. */
  runJob<Result>(generator: Generator<unknown, Result, void>, options: JobOptions<Result> = {}): JobHandle<Result> {
    if (this.disposed) throw new Error("Cannot run a job on a disposed RuntimeScope");
    if (!this.#jobs) throw new Error("RuntimeScope.runJob requires a platform JobScheduler");
    let active = true, stepping = false, closed = false;
    let source: Generator<unknown, Result, void> | undefined = generator;
    let native: Disposable | undefined;
    let settled = false;
    let resolve: ((value: Result | undefined) => void) | undefined;
    let reject: ((error: unknown) => void) | undefined;
    const promise = new Promise<Result | undefined>((done, fail) => { resolve = done; reject = fail; });
    // The owned task may be observed through onError instead; callers can still await the original rejection.
    void promise.catch(() => {});
    const settle = (value?: Result): void => {
      if (settled) return; settled = true;
      const done = resolve; resolve = undefined; reject = undefined; done?.(value);
    };
    const fail = (error: unknown): void => {
      if (!settled) {
        settled = true;
        const failed = reject; resolve = undefined; reject = undefined; failed?.(error);
      }
      if (this.disposed) throw error;
      if (options.onError) this.#invoke(() => options.onError!(error));
      else if (this.#onError) this.#onError(error);
    };
    const finish = (): void => { active = false; this.#jobHandles.delete(handle); handle.cancel = NOOP; };
    const close = (): void => {
      if (closed || stepping) return;
      closed = true;
      const current = source; source = undefined;
      current?.return(undefined as Result);
    };
    const handle: JobHandle<Result> = { promise, cancel: () => {
      if (!active) return;
      finish(); settle();
      try { native?.cancel(); } finally { try { close(); } catch (error) { if (!this.disposed && options.onError) options.onError(error); else throw error; } }
    } };
    const complete = (result: Result) => this.#invoke(() => options.onComplete?.(result));
    const wrapped = (function* (): Generator<void, void, void> {
      try {
        while (active) {
          let result: IteratorResult<unknown, Result>;
          stepping = true;
          try { result = source!.next(); } finally { stepping = false; }
          if (!active) return; // cancellation during next(): close safely in finally
          if (result.done) {
            closed = true; source = undefined; finish(); settle(result.value); complete(result.value); return;
          }
          yield;
        }
      } catch (error) { finish(); fail(error); }
      finally {
        finish();
        try { close(); } catch (error) { fail(error); }
        settle();
      }
    })();
    this.#jobHandles.add(handle);
    try {
      native = this.#jobs.runJob(wrapped);
      if (!active) native.cancel();
    } catch (error) {
      finish();
      if (!settled) { settled = true; const failed = reject; resolve = undefined; reject = undefined; failed?.(error); }
      try { close(); } catch (cleanupError) { options.onError?.(cleanupError); }
      throw error;
    }
    return handle;
  }

  schedule(delay: number, callback: () => void): Disposable {
    if (this.disposed) throw new Error("Cannot schedule on a disposed RuntimeScope");
    let active = true, inner: Disposable | undefined;
    const handle: Disposable = {
      cancel: () => {
        if (!active) return;
        active = false; this.#tasks.delete(handle);
        handle.cancel = NOOP;
        inner?.cancel();
      },
    };
    this.#tasks.add(handle);
    try {
      inner = this.#clock.schedule(delay, () => {
        if (!active || this.disposed) return;
        active = false; this.#tasks.delete(handle);
        handle.cancel = NOOP;
        this.#invoke(callback);
      });
      // Registration can synchronously stop the scope before returning its native handle.
      if (!active) inner.cancel();
      else if (this.disposed) handle.cancel();
    } catch (error) {
      active = false; this.#tasks.delete(handle);
      throw error;
    }
    return handle;
  }

  /** Pure derived work. A new immutable revision retires ALL previous keys.
   * No TTL, tick reads or caller invalidation. Failures are never cached.
   * Secondary keys are bounded (FIFO); separate tables use separate scopes.
   */
  memo<Revision, Value>(compute: (revision: Revision) => Value): (revision: Revision) => Value;
  memo<Revision, Key, Value>(compute: (revision: Revision, key: Key) => Value,
    maxEntries?: number): (revision: Revision, key: Key) => Value;
  memo<Revision, Key, Value>(compute: (revision: Revision, key: Key) => Value,
    maxEntries = 64): (revision: Revision, key: Key) => Value {
    if (this.disposed) throw new Error("Cannot memoize on a disposed RuntimeScope");
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new Error("Invalid memo capacity");
    let seen = false, revision: Revision | undefined;
    const values = new Map<Key, Value>();
    this.use({ cancel: () => { values.clear(); revision = undefined; seen = false; } });
    return (input, key) => {
      // Disposal releases retained results, not the caller's read-only API.
      // Explicit reads of a stopped game can still project its final facts.
      if (this.disposed) return compute(input, key);
      if (!seen || !Object.is(revision, input)) { values.clear(); revision = input; seen = true; }
      if (values.has(key)) return values.get(key)!;
      const value = compute(input, key);
      // A computation can reenter the host or dispose its owner. Never publish
      // its result under a different revision or resurrect a disposed memo.
      if (!this.disposed && Object.is(revision, input)) {
        if (values.size >= maxEntries) values.delete(values.keys().next().value!);
        values.set(key, value);
      }
      return value;
    };
  }

  /** Source-driven recurrence. Empty demand owns NO timer; source commits
   * start/stop the existing native interval. Cleanup retries use that same
   * interval, not a second lifecycle or a manually maintained work state.
   */
  poll<State>(options: RuntimePollOptions<State>): Disposable {
    if (this.disposed) throw new Error("Cannot poll on a disposed RuntimeScope");
    if (!Number.isInteger(options.ticks) || options.ticks < 1) throw new Error("Invalid poll interval");
    const owner = this.child();
    let timer: Disposable | undefined;
    const stop = () => { const previous = timer; timer = undefined; previous?.cancel(); };
    owner.use({ cancel: stop });
    const start = () => {
      if (!timer && !owner.disposed) timer = owner.interval(options.ticks, () => update(true));
    };
    const update = (sample: boolean): void => {
      if (owner.disposed) return;
      try {
        const state = options.source.state;
        if (options.active(state)) {
          start();
          if (sample && !owner.disposed) options.run(state);
        } else if (options.clear?.() === "retry") start();
        else stop();
      } catch (error) {
        // A transient read/write failure must not silently kill observation or
        // strand a failed cleanup. The next fire reevaluates current demand.
        start();
        if (options.onError) { try { options.onError(error); } catch { /* observational */ } }
        else if (this.#onError) this.#onError(error);
        else throw error;
      }
    };
    try {
      owner.subscribe(listener => options.source.onCommitted(listener), () => update(false));
      update(false);
    } catch (error) { owner.dispose(); throw error; }
    return { cancel: () => owner.dispose() };
  }

  /**
   * Recurring work owned by this scope. The platform timer table repeats the
   * callback, so a board that polls every two ticks registers one native timer
   * instead of paying a native re-schedule on every fire. The handle is an
   * ordinary scope task: `dispose()` (including from inside the callback) stops
   * the next fire too. Clocks without a native interval fall back to a
   * self-rescheduling `schedule` chain with the same cadence and lifetime.
   */
  interval(ticks: number, callback: () => void): Disposable {
    if (this.disposed) throw new Error("Cannot open an interval on a disposed RuntimeScope");
    if (!Number.isFinite(ticks) || ticks < 1) throw new Error("RuntimeScope.interval requires a positive tick count");
    let active = true, inner: Disposable | undefined;
    const handle: Disposable = {
      cancel: () => {
        if (!active) return;
        active = false; this.#tasks.delete(handle);
        handle.cancel = NOOP;
        inner?.cancel();
      },
    };
    this.#tasks.add(handle);
    const fire = (): void => {
      if (!active) return;
      if (this.disposed) { handle.cancel(); return; }
      this.#invoke(callback);
    };
    try {
      const repeat = this.#clock.interval;
      if (repeat) inner = repeat.call(this.#clock, ticks, fire);
      else {
        // Same cadence and lifetime where the platform only schedules once.
        const arm = (): void => {
          if (!active) return;
          inner = this.#clock.schedule(ticks, () => { arm(); fire(); });
        };
        arm();
      }
      // Registration can synchronously stop the scope before returning its native handle.
      if (!active) inner?.cancel();
      else if (this.disposed) handle.cancel();
    } catch (error) {
      active = false; this.#tasks.delete(handle);
      throw error;
    }
    return handle;
  }

  /**
   * Hand a runtime resource to the scope. It is cancelled on `dispose()`; the
   * returned handle cancels it earlier and detaches it from the scope.
   */
  use(disposable: Disposable): Disposable {
    let active = true;
    const handle: Disposable = {
      cancel: () => {
        if (!active) return;
        active = false; this.#owned.delete(handle);
        // Handles capture themselves (and this scope) in their cancel closure.
        // QuickJS frees cycles only via its cycle collector, which Bedrock runs
        // lazily, so a stopped scope could stay alive for a long time. Replace
        // the closure once it is cancelled so plain refcounting can release it.
        handle.cancel = NOOP;
        disposable.cancel();
      },
    };
    if (this.disposed) handle.cancel();
    else this.#owned.add(handle);
    return handle;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#parent) this.#parent.#children.delete(this);
    this.#parent = undefined;
    const errors: unknown[] = [];
    const cancel = (resource: Disposable): void => { try { resource.cancel(); } catch (error) { errors.push(error); } };
    const onDispose = this.#onDispose;
    this.#onDispose = undefined;
    // The error callback often closes over its owner scope. Keeping it would
    // retain a disposed scope (and its parent link chain) until the cycle
    // collector runs; cleared here, ordinary refcounting can release it.
    this.#onError = undefined;
    try { onDispose?.(); } catch (error) { errors.push(error); }
    for (const child of [...this.#children]) cancel({ cancel: () => child.dispose() });
    this.#children.clear();
    for (const task of [...this.#tasks]) cancel(task);
    this.#tasks.clear();
    for (const job of [...this.#jobHandles]) cancel(job);
    this.#jobHandles.clear();
    for (const owned of [...this.#owned]) cancel(owned);
    this.#owned.clear();
    if (errors.length) throw new AggregateError(errors, "RuntimeScope cleanup failed");
  }
}

