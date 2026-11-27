import type { World, System, Player } from "@minecraft/server";
import type { RuntimeScope } from "../../runtime.ts";
import type { MinecraftReads } from "../read.ts";
export interface MinecraftEventHost {
  readonly scope: RuntimeScope;
  readonly world: Pick<World, "beforeEvents" | "afterEvents" | "getDimension">;
  readonly system: Pick<System, "run" | "clearRun" | "currentTick" | "beforeEvents">;
  readonly report: (boundary: string, error: unknown, detail?: string) => void;
  readonly invalidate?: (id: string) => void;
  readonly read: Pick<MinecraftReads<Player>, "player">;
}
export interface MinecraftEventSignal<E> {
  subscribe(listener: (event: E) => void): unknown;
  unsubscribe?(listener: (event: E) => void): unknown;
}
export function subscribeMinecraftEvent<E>(host: MinecraftEventHost, signal: MinecraftEventSignal<E>, listener: (event: E) => void): void {
  host.scope.subscribe<[E]>(callback => { signal.subscribe(callback); return () => signal.unsubscribe?.(callback); }, listener);
}
/** Preserve native run's writable phase and own cancellation in the existing scope. */
export function deferMinecraftEvent(host: MinecraftEventHost, callback: () => void, delay?: number): void {
  if (host.scope.disposed) return;
  if (delay !== undefined) { host.scope.schedule(delay, callback); return; }
  let handle: { cancel(): void } | undefined;
  const id = host.system.run(() => { handle?.cancel(); if (!host.scope.disposed) callback(); });
  handle = host.scope.use({ cancel: () => host.system.clearRun(id) });
}

/** Diagnostics are observational and cannot interrupt other registered resources. */
export function eventDiagnostics(host: MinecraftEventHost): MinecraftEventHost["report"] {
  return (...args) => { try { host.report(...args); } catch { /* report only */ } };
}
