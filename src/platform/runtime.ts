import type { Clock, JobScheduler } from "../runtime.ts";

/** Structural subset of @minecraft/server.System; inject the actual `system`. */
export interface MinecraftSystem {
  readonly currentTick: number;
  runTimeout(callback: () => void, tickDelay: number): number;
  runInterval(callback: () => void, tickInterval: number): number;
  clearRun(runId: number): void;
  runJob(generator: Generator<void, void, void>): number;
  clearJob(jobId: number): void;
}

/** Native timers for deadlines, native intervals for recurrence, native runJob for device-dependent work budgets. */
export function createMinecraftRuntime(system: MinecraftSystem): Clock & JobScheduler {
  return {
    now: () => system.currentTick,
    schedule: (delay, callback) => {
      const id = system.runTimeout(callback, delay);
      let cancelled = false;
      return { cancel: () => { if (!cancelled) { cancelled = true; system.clearRun(id); } } };
    },
    interval: (ticks, callback) => {
      const id = system.runInterval(callback, ticks);
      let cancelled = false;
      return { cancel: () => { if (!cancelled) { cancelled = true; system.clearRun(id); } } };
    },
    runJob: generator => {
      const id = system.runJob(generator);
      let cancelled = false;
      return { cancel: () => { if (!cancelled) { cancelled = true; system.clearJob(id); } } };
    },
  };
}

export {
  PrivateEntityPropertySurface,
  observeMinecraftInput,
  MinecraftVisualRecovery,
  type MinecraftVisualRecoveryOptions,
  type MinecraftOverrideEntity,
  type MinecraftOverrideViewer,
  type MinecraftPrivatePropertyView,
} from "./presentation.ts";
export * from "./read.ts";
export * from "./spatial.ts";
export * from "./cursor.ts";
export * from "./resources.ts";
export { createMinecraftPlatform } from "./platform.ts";
export * from "./assembly.ts";
export * from "./visual.ts";
export * from "./text.ts";
export * from "./events/host.ts";
export * from "./events/input.ts";
export * from "./events/block-input.ts";
export * from "./events/explosion.ts";
export * from "./events/health.ts";
export * from "./events/drops.ts";
export * from "./events/block-resources.ts";
export * from "./events/placement.ts";
export * from "./events/gesture.ts";

export * from "./seats.ts";
export * from "./world-resources.ts";
