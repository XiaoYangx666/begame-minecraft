import type { MinecraftEntity } from "./read.ts";
import type { RuntimeScope } from "../runtime.ts";

/** Mechanisms for concrete world owners; no persistence or Game lifecycle. */
export interface BlockPosition { readonly x: number; readonly y: number; readonly z: number }

export function assemblyMemberAt<T extends BlockPosition>(members: readonly T[], position: BlockPosition): T | undefined {
  return members.find(member => member.x === position.x && member.y === position.y && member.z === position.z);
}

export function assemblyChunksLoaded(members: readonly BlockPosition[], isLoaded: (position: BlockPosition) => boolean): boolean {
  const visited = new Set<string>();
  for (const member of members) {
    const key = `${Math.floor(member.x / 16)}:${Math.floor(member.z / 16)}`;
    if (visited.has(key)) continue;
    try { if (!isLoaded(member)) return false; } catch { return false; }
    visited.add(key);
  }
  return true;
}

/** Preflight ALL chunks before interpreting absence as physical damage. */
export function inspectAssembly<T extends BlockPosition>(
  members: readonly T[], isLoaded: (position: BlockPosition) => boolean,
  probe: (member: T) => "intact" | "damaged" | "unknown",
): "intact" | "damaged" | "unknown" {
  if (!assemblyChunksLoaded(members, isLoaded)) return "unknown";
  let damaged = false;
  for (const member of members) {
    try {
      const result = probe(member);
      if (result === "unknown") return "unknown";
      if (result === "damaged") damaged = true;
    } catch { return "unknown"; }
  }
  return damaged ? "damaged" : "intact";
}

/** Capture every original before writing. Rollback also covers a throwing partial write. */
export function writeAssembly<T, S>(members: readonly T[], capture: (member: T) => S,
  write: (member: T) => void, restore: (member: T, original: S) => void,
  onRollbackError: (error: unknown) => void): () => void {
  const originals = members.map(capture);
  let attempted = 0;
  const rollback = () => {
    for (let index = attempted - 1; index >= 0; index--) {
      try { restore(members[index], originals[index]); } catch (error) { onRollbackError(error); }
    }
    attempted = 0;
  };
  try {
    for (const member of members) { attempted++; write(member); }
  } catch (error) { rollback(); throw error; }
  return rollback;
}

/** Only the concrete owner's recorded members, never a nearby-block radius. */
export function clearAssembly<T>(members: readonly T[], matches: (member: T) => boolean,
  clear: (member: T) => void, onError: (error: unknown, member: T) => void): void {
  for (const member of members) {
    try { if (matches(member)) clear(member); } catch (error) { onError(error, member); }
  }
}

/** Preflight the complete footprint before clearing any proven owned member.
 * Foreign members are preserved. Unknown preflight reads prevent all writes;
 * uncertainty during cleanup stops subsequent writes without rolling back prior removals.
 * The concrete World supplies ownership proof, mutation and diagnostics.
 */
export function clearOwnedAssembly<T extends BlockPosition>(
  members: readonly T[], isLoaded: (position: BlockPosition) => boolean,
  probe: (member: T) => "owned" | "foreign" | "unknown",
  clear: (member: T) => void, onError: (error: unknown, member: T) => void,
  options: { readonly allowEmpty?: boolean } = {},
): boolean {
  if (!assemblyChunksLoaded(members, isLoaded)) return false;
  const owned: T[] = [];
  try {
    for (const member of members) {
      const result = probe(member);
      if (result === "unknown") return false;
      if (result === "owned") owned.push(member);
    }
  } catch { return false; }
  let removed = 0;
  // Reconfirm each member immediately before the write. Stop on uncertainty:
  // earlier writes may invoke host callbacks that unload or replace resources.
  for (const member of owned) {
    try {
      const ownership = probe(member);
      if (ownership === "unknown") throw new Error("Ownership became unknown during cleanup");
      if (ownership === "owned") { clear(member); removed++; }
    } catch (error) {
      onError(error, member);
      return false;
    }
  }
  return removed > 0 || options.allowEmpty === true;
}

export interface ResourceIdentity {
  readonly key: string;
  /** Native object identity, not only the potentially reused native id. */
  readonly source: object;
  /** Dimension/layout/position/record identity captured fresh by the World. */
  readonly revision: string;
}

export type ResourceIntegrity = "intact" | "damaged" | "unknown";

/** Bounded observation probes. No cached result is used by read or deletion. */
export function createMinecraftResourceProbes(scope: RuntimeScope, clock: { now(): number },
  options: { readonly maxEntries?: number } = {}) {
  const limit = options.maxEntries ?? 256;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid resource probe capacity");
  const entries = new Map<string, { identity: ResourceIdentity; policy: string; due: number; value: ResourceIntegrity }>();
  const live = () => { if (scope.disposed) throw new Error("Minecraft resources disposed"); };
  scope.use({ cancel: () => entries.clear() });
  return Object.freeze({
    read(identity: ResourceIdentity, probe: () => ResourceIntegrity): ResourceIntegrity {
      live(); entries.delete(identity.key); return probe();
    },
    observe(identity: ResourceIdentity, probe: () => ResourceIntegrity,
      policy: { readonly ticks?: number; readonly retryTicks?: number; readonly stagger?: boolean } = {}): ResourceIntegrity {
      live();
      const ticks = policy.ticks ?? 2, retry = policy.retryTicks ?? ticks;
      if (![ticks, retry].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("Invalid probe interval");
      const now = clock.now(), hit = entries.get(identity.key);
      const policyKey = `${ticks}:${retry}:${!!policy.stagger}`;
      if (hit && hit.policy === policyKey && hit.identity.source === identity.source && hit.identity.revision === identity.revision && now < hit.due) return hit.value;
      // Thrown probes never publish a new cache window.
      entries.delete(identity.key);
      const value = probe();
      let due = now + (value !== "intact" ? retry : ticks);
      if (policy.stagger && value === "intact") {
        let hash = 2166136261;
        for (const c of identity.key) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
        const delta = ((hash >>> 0) % ticks - now % ticks + ticks) % ticks;
        due = now + (delta || ticks);
      }
      for (const [key, entry] of entries) if (entry.due <= now) entries.delete(key);
      if (entries.size >= limit) entries.delete(entries.keys().next().value!);
      entries.set(identity.key, { identity: { ...identity }, policy: policyKey, due, value });
      return value;
    },
    forget(key: string): void { entries.delete(key); },
    get size() { return entries.size; },
  });
}


/** Capture authority identity before consulting observation caches. */
export function resourceIdentity(entity: MinecraftEntity, revision = ""): ResourceIdentity {
  const { x, y, z } = entity.location;
  return { key: entity.id, source: entity,
    revision: JSON.stringify([entity.isValid, entity.dimension.id, x, y, z, entity.getRotation().y, revision]) };
}

/** Publish a newly spawned resource only after its concrete owner persisted identity.
 * Record format and all recovery/business policy stay with that owner.
 */
export function createRecordedEntity<E>(spawn: () => E, persist: (entity: E) => void,
  remove: (entity: E) => void, onError: (error: unknown) => void): E {
  const entity = spawn();
  try { persist(entity); return entity; }
  catch (error) {
    try { remove(entity); } catch (cleanup) { try { onError(cleanup); } catch { /* report only */ } }
    throw error;
  }
}
/** Current availability only: unknown suspends runtime, never authorizes deletion. */
export function inspectMinecraftAnchor(anchor: { readonly isValid: boolean },
  dimension: { isChunkLoaded(point: BlockPosition): boolean }, point: BlockPosition):
  "available" | "chunk-unloaded" | "chunk-probe-failed" | "anchor-invalid" {
  try {
    if (!dimension.isChunkLoaded(point)) return "chunk-unloaded";
    return anchor.isValid ? "available" : "anchor-invalid";
  } catch { return "chunk-probe-failed"; }
}
