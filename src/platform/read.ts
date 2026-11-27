import type { RuntimeScope } from "../runtime.ts";

export interface MinecraftVector { readonly x: number; readonly y: number; readonly z: number }
export interface MinecraftEntity {
  readonly id: string;
  readonly typeId?: string;
  readonly isValid: boolean;
  readonly dimension: { readonly id: string };
  readonly location: MinecraftVector;
  getRotation(): { readonly x: number; readonly y: number };
}
export interface MinecraftPlayer extends MinecraftEntity {
  readonly isSneaking: boolean;
  getHeadLocation(): MinecraftVector;
  getViewDirection(): MinecraftVector;
}
export interface EntityFacts {
  readonly id: string;
  readonly valid: boolean;
  readonly dimensionId: string | undefined;
  readonly location: MinecraftVector | undefined;
  readonly rotation: { readonly x: number; readonly y: number } | undefined;
  readonly rotationY: number | undefined;
}
export interface PlayerFacts extends EntityFacts {
  readonly isSneaking: boolean | undefined;
  readonly headLocation: MinecraftVector | undefined;
  readonly viewDirection: MinecraftVector | undefined;
}
export interface MinecraftReads<P extends MinecraftPlayer = MinecraftPlayer> {
  players(): readonly P[];
  getPlayer(id: string): P | undefined;
  player(player: P): PlayerFacts;
  entity(entity: MinecraftEntity): EntityFacts;
}
function safe<T>(read: () => T): T | undefined { try { return read(); } catch { return undefined; } }
function vector(read: () => MinecraftVector): MinecraftVector | undefined {
  return safe(() => { const v = read(); return Object.freeze({ x: v.x, y: v.y, z: v.z }); });
}
type Field = "valid" | "dimensionId" | "location" | "rotation" | "isSneaking" | "headLocation" | "viewDirection";
interface Sample { readonly source: MinecraftEntity; readonly fields: Map<Field, unknown> }

/** Current reads create fresh lazy facts per call; only observe() shares facts.
 * One instance belongs to a platform host scope, shared across its games.
 * Observations are synchronous capabilities: native ticks cannot advance inside
 * their callback. They expire on return (including a returned Promise), or when
 * a nested observation enters a new tick. No per-field native tick getter.
 */
export function createMinecraftReads<P extends MinecraftPlayer>(scope: RuntimeScope,
  world: { getPlayers(): readonly (P | undefined)[]; getEntity?(id: string): MinecraftEntity | undefined }, clock: { now(): number },
  options: { readonly maxEntries?: number } = {}) {
  const limit = options.maxEntries ?? 1024;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid native read capacity");
  let tick = -Infinity;
  let players: readonly P[] | undefined;
  let index: ReadonlyMap<string, P> | undefined;
  const samples = new Map<string, Sample>();
  const live = () => { if (scope.disposed) throw new Error("Minecraft reads disposed"); };
  const clear = () => { players = undefined; index = undefined; samples.clear(); };
  scope.use({ cancel: clear });
  const list = () => Object.freeze(world.getPlayers().filter((p): p is P => p != null));
  function facts(source: MinecraftEntity, check: () => void, sample?: Sample): PlayerFacts {
    function field<T>(key: Field, read: () => T): T | undefined {
      check();
      if (!sample) return safe(read);
      if (!sample.fields.has(key)) sample.fields.set(key, safe(read));
      return sample.fields.get(key) as T | undefined;
    }
    const valid = () => field("valid", () => source.isValid === true) === true;
    const rotation = () => field("rotation", () => {
      if (!valid()) return undefined;
      const r = source.getRotation(); return Object.freeze({ x: r.x, y: r.y });
    });
    const p = source as MinecraftPlayer;
    return Object.freeze({ id: source.id,
      get valid() { return valid(); },
      get dimensionId() { return field("dimensionId", () => valid() ? source.dimension.id : undefined); },
      get location() { return field("location", () => valid() ? vector(() => source.location) : undefined); },
      get rotation() { return rotation(); },
      get rotationY() { return rotation()?.y; },
      get isSneaking() { return field("isSneaking", () => valid() ? p.isSneaking : undefined); },
      get headLocation() { return field("headLocation", () => valid() ? vector(() => p.getHeadLocation()) : undefined); },
      get viewDirection() { return field("viewDirection", () => valid() ? vector(() => p.getViewDirection()) : undefined); },
    });
  }
  const read: MinecraftReads<P> = Object.freeze({
    players: () => { live(); return list(); },
    getPlayer: (id: string) => {
      live();
      if (world.getEntity) {
        const entity = safe(() => world.getEntity!(id));
        return entity?.typeId === "minecraft:player" ? entity as P : undefined;
      }
      return list().find(p => p.id === id);
    },
    player: (p: P) => { live(); return facts(p, live, { source: p, fields: new Map() }); },
    entity: (e: MinecraftEntity) => { live(); return facts(e, live, { source: e, fields: new Map() }); },
  });
  function observe<T>(callback: (frame: MinecraftReads<P>) => T): T {
    live(); const frameTick = clock.now();
    if (tick !== frameTick) { clear(); tick = frameTick; }
    let active = true;
    const check = () => {
      live();
      if (!active || tick !== frameTick) throw new Error("Minecraft observation expired");
    };
    const observedPlayers = () => { check(); return players ??= list(); };
    const views = new WeakMap<MinecraftEntity, PlayerFacts>();
    const sample = (source: MinecraftEntity): PlayerFacts => {
      check(); const previous = views.get(source); if (previous) return previous;
      let hit = samples.get(source.id);
      if (hit?.source !== source) {
        hit = { source, fields: new Map() };
        samples.delete(source.id);
        if (samples.size >= limit) samples.delete(samples.keys().next().value!);
        samples.set(source.id, hit);
      }
      const view = facts(source, check, hit); views.set(source, view); return view;
    };
    const frame: MinecraftReads<P> = Object.freeze({
      players: observedPlayers,
      getPlayer: (id: string) => { check(); index ??= new Map(observedPlayers().map(p => [p.id, p])); return index.get(id); },
      player: sample, entity: sample,
    });
    try { return callback(frame); } finally { active = false; }
  }
  return Object.freeze({ read, observe,
    /** Prediction invalidation after host writes/events. Current reads never require this. */
    invalidate: (source?: MinecraftEntity | string) => {
      live(); if (source) samples.delete(typeof source === "string" ? source : source.id); else clear();
    },
    get size() { return samples.size; },
  });
}
