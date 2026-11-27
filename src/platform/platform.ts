import type { RuntimeScope } from "../runtime.ts";
import { createMinecraftReads, type MinecraftPlayer, type MinecraftEntity } from "./read.ts";
import { createMinecraftResourceProbes } from "./resources.ts";

/** Composition only. The supplied existing host scope owns all caches. */
export function createMinecraftPlatform<P extends MinecraftPlayer>(scope: RuntimeScope,
  world: { getPlayers(): readonly (P | undefined)[]; getEntity?(id: string): MinecraftEntity | undefined }, clock: { now(): number }) {
  const reads = createMinecraftReads(scope, world, clock);
  return Object.freeze({ read: reads.read, observe: reads.observe, invalidate: reads.invalidate,
    get size() { return reads.size; }, resources: createMinecraftResourceProbes(scope, clock) });
}
