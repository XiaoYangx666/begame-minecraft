import type { Dimension, Entity } from "@minecraft/server";
import { assemblyChunksLoaded, type BlockPosition } from "./resources.ts";

/** Check whether every chunk within a small horizontal radius around a point is loaded. */
export function neighborhoodChunksLoaded(
  dimension: Pick<Dimension, "isChunkLoaded"> | undefined,
  point: BlockPosition,
  radius: number,
): boolean {
  if (!dimension?.isChunkLoaded) return false;
  const r = Math.max(0, radius);
  const points: BlockPosition[] = r === 0
    ? [point]
    : [
        point,
        { x: point.x - r, y: point.y, z: point.z - r },
        { x: point.x + r, y: point.y, z: point.z - r },
        { x: point.x - r, y: point.y, z: point.z + r },
        { x: point.x + r, y: point.y, z: point.z + r },
      ];
  return assemblyChunksLoaded(points, p => dimension.isChunkLoaded(p));
}

/**
 * One derived visual resource bound to a persistent Anchor through an owner key
 * in the visual's own Dynamic Properties. The Anchor stays the identity and
 * persistence owner; the visual may be missing, reused, rebuilt or reclaimed at
 * any time. This module owns no state, catalog, subscription or lifecycle.
 */
export interface VisualBinding {
  /** DP key on the derived visual holding the id of the Anchor that owns it. */
  readonly ownerKey: string;
  /** Maximum distance between an Anchor and a derived visual that may bind to it. */
  readonly bindDistance: number;
}

/** `undefined` = no owner recorded; `null` = the owner property could not be read. */
export type VisualOwnerId = string | undefined | null;

/** null means the read failed, which is never evidence that a visual is unowned. */
export function visualOwnerId(visual: Entity, binding: VisualBinding): VisualOwnerId {
  try {
    const value = visual.getDynamicProperty(binding.ownerKey);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return null;
  }
}

function dimensionIdOf(entity: Entity): string | undefined {
  const dimension = (entity as { dimension?: { id?: string } }).dimension;
  return typeof dimension?.id === "string" ? dimension.id : undefined;
}

function isVisualAtAnchor(anchor: Entity, visual: Entity, binding: VisualBinding): boolean {
  const a = anchor.location;
  const v = visual.location;
  return Math.abs(a.x - v.x) <= binding.bindDistance &&
    Math.abs(a.y - v.y) <= binding.bindDistance &&
    Math.abs(a.z - v.z) <= binding.bindDistance;
}

/** Loaded derived visuals of the accepted types at this anchor position. */
export function nearbyVisuals(
  anchor: Entity,
  binding: VisualBinding,
  visualTypes: readonly string[]
): Entity[] {
  if (!anchor.isValid) throw new Error("Visual Anchor unavailable");
  if (anchor.dimension.isChunkLoaded && !anchor.dimension.isChunkLoaded(anchor.location)) throw new Error("Visual Anchor chunk unknown");
  const found: Entity[] = [];
  for (const typeId of visualTypes) {
    // An unreadable query is not an empty result: callers must not spawn a
    // replacement simply because discovery failed.
    const candidates = anchor.dimension.getEntities({
      type: typeId,
      location: anchor.location,
      maxDistance: binding.bindDistance,
    });
    for (const candidate of candidates) {
      if (!candidate.isValid) continue;
      if (!isVisualAtAnchor(anchor, candidate, binding)) continue;
      // A failed owner read is unknown: this visual may belong to this anchor.
      if (visualOwnerId(candidate, binding) === null) throw new Error("Unreadable visual owner: " + candidate.id);
      found.push(candidate);
    }
  }
  return found;
}

export function ownsVisual(visual: Entity, binding: VisualBinding, anchorId: string): boolean {
  return visual.isValid && visualOwnerId(visual, binding) === anchorId;
}

/** Release before forgetting the reference: assigning the result is safe when native removal throws. */
export function releaseVisual(visual: Entity | undefined): undefined {
  if (visual?.isValid) visual.remove();
  return undefined;
}

/** Best-effort removal of one derived visual; never a physical resource. */
export function removeVisual(visual: Entity | undefined): boolean {
  try { if (!visual?.isValid) return true; visual.remove(); invalidateEntityProperties(visual); return true; }
  catch { return false; }
}

function yawDifference(a: number, b: number): number {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180);
}

/**
 * Keep the one usable visual this anchor owns and collapse its accidental
 * duplicates. Visuals owned by another anchor are that anchor's business, so
 * they are left untouched here.
 */
export function findBoundVisual(
  anchor: Entity,
  binding: VisualBinding,
  visualTypes: readonly string[],
  accept: (visual: Entity) => boolean = visual => ownsVisual(visual, binding, anchor.id)
): Entity | undefined {
  let keep: Entity | undefined;
  for (const candidate of nearbyVisuals(anchor, binding, visualTypes)) {
    if (!ownsVisual(candidate, binding, anchor.id)) continue;
    if (!keep && accept(candidate)) { keep = candidate; continue; }
    if (!removeVisual(candidate)) throw new Error("Visual cleanup pending: " + candidate.id);
  }
  return keep;
}

/** Bind a freshly spawned visual; a failed write is reported to the caller. */
export function bindVisual(visual: Entity, binding: VisualBinding, anchorId: string): void {
  visual.setDynamicProperty(binding.ownerKey, anchorId);
  invalidateEntityProperties(visual);
}

/** Move and rotate a reused visual back onto its anchor. */
export function reconcileVisualTransform(
  anchor: Entity,
  visual: Entity,
  tolerance = 0.01
): void {
  if (!anchor.isValid || !visual.isValid) return;
  reconcileEntityTransform(visual, anchor.location, anchor.getRotation().y, tolerance);
}

/** Shared transform write; concrete resources choose their authoritative target. */
export function reconcileEntityTransform(entity: Pick<Entity, "isValid" | "location" | "getRotation" | "teleport" | "setRotation">,
  point: { x: number; y: number; z: number }, yaw: number, tolerance = .01): void {
  if (!entity.isValid) return;
  const at = entity.location;
  if (Math.abs(at.x - point.x) <= tolerance && Math.abs(at.y - point.y) <= tolerance && Math.abs(at.z - point.z) <= tolerance
    && yawDifference(entity.getRotation().y, yaw) <= .5) return;
  entity.teleport(point); entity.setRotation({ x: 0, y: yaw });
}

export interface VisualAdoption {
  /** Every derived type this anchor may have created, for leftover recognition. */
  readonly visualTypes: readonly string[];
  /** Reuse criteria for one candidate (owner, type and facing are the game's policy). */
  readonly accept: (visual: Entity) => boolean;
  /** Spawn and bind a new derived visual; throws when the world refuses it. */
  readonly create: () => Entity;
}

/**
 * Adopt this anchor's visual, collapse its duplicates and reclaim ownerless
 * projections. A different owner is never evidence of a stale resource;
 * foreign and unreadable ownership are left to the resource owner's policy.
 */
export function adoptOrCreateVisual(
  anchor: Entity,
  binding: VisualBinding,
  adoption: VisualAdoption
): Entity {
  let keep: Entity | undefined;
  for (const candidate of nearbyVisuals(anchor, binding, adoption.visualTypes)) {
    const owner = visualOwnerId(candidate, binding);
    if (owner === null || (owner !== undefined && owner !== anchor.id)) continue;
    if (!keep && owner === anchor.id && adoption.accept(candidate)) { keep = candidate; continue; }
    // Only ownerless projections or this anchor's unusable/duplicate instances.
    if (!removeVisual(candidate)) throw new Error("Visual cleanup pending: " + candidate.id);
  }
  return keep ?? adoption.create();
}

export interface VisualInspection {
  /** Accepted derived type for one *loaded* Anchor type; undefined = not our Anchor. */
  readonly visualTypeFor: (ownerTypeId: string) => string | undefined;
  /** Resolve a loaded entity by id; an unloaded owner is unknown, not damage. */
  readonly resolveOwner: (id: string) => Entity | undefined;
  /** Rotation difference in degrees above which a visual no longer matches. */
  readonly rotationTolerance?: number;
  /**
   * When true, a missing owner whose expected bindDistance neighborhood chunks
   * are all loaded is treated as positive evidence ("discard") rather than "unknown".
   */
  readonly discardWhenOwnerMissing?: boolean;
}

export type VisualVerdict = "keep" | "discard" | "unknown";

/**
 * Validate one loaded derived visual against its recorded owner. Only positive
 * evidence discards a visual: an unreadable owner property, an unloaded owner
 * or a missing entity is "unknown" and must be left alone.
 */
function inspectBoundVisualDetails(
  visual: Entity,
  binding: VisualBinding,
  inspection: VisualInspection
): { readonly verdict: VisualVerdict; readonly ownerId?: string } {
  if (!visual.isValid) return { verdict: "unknown" };
  const ownerId = visualOwnerId(visual, binding);
  if (ownerId === null) return { verdict: "unknown" };
  // Ownerless visuals are older/legacy derived resources; the owner recreates them.
  if (!ownerId) return { verdict: "discard" };
  let owner: Entity | undefined;
  try { owner = inspection.resolveOwner(ownerId); } catch { return { verdict: "unknown" }; }
  if (!owner?.isValid) {
    if (inspection.discardWhenOwnerMissing && neighborhoodChunksLoaded(visual.dimension, visual.location, binding.bindDistance)) {
      return { verdict: "discard", ownerId };
    }
    return { verdict: "unknown" };
  }
  if (owner.dimension.isChunkLoaded && !owner.dimension.isChunkLoaded(owner.location)) return { verdict: "unknown" };
  const expected = inspection.visualTypeFor(owner.typeId);
  if (!expected) return { verdict: "discard" };
  if (visual.typeId !== expected) return { verdict: "discard" };
  // A dimension mismatch is positive evidence; an unavailable dimension is not.
  const ownerDimension = dimensionIdOf(owner);
  const visualDimension = dimensionIdOf(visual);
  if (ownerDimension !== undefined && visualDimension !== undefined &&
    ownerDimension !== visualDimension) return { verdict: "discard" };
  if (!isVisualAtAnchor(owner, visual, binding)) return { verdict: "discard" };
  if (inspection.rotationTolerance !== undefined &&
    yawDifference(owner.getRotation().y, visual.getRotation().y) > inspection.rotationTolerance) {
    return { verdict: "discard" };
  }
  return { verdict: "keep", ownerId };
}

/** Pure tri-state inspection without mutation. */
export function inspectBoundVisual(
  visual: Entity,
  binding: VisualBinding,
  inspection: VisualInspection
): VisualVerdict {
  try { return inspectBoundVisualDetails(visual, binding, inspection).verdict; } catch { return "unknown"; }
}

/**
 * Destructive cleanup of derived game projections; only a positively
 * verified owner permits comparison with its currently tracked visual.
 * Unloaded/unreadable owners and visual DPs remain unknown, never deletion evidence.
 */
export function inspectGameVisual(
  visual: Entity,
  binding: VisualBinding,
  inspection: VisualInspection,
  currentVisualId: (ownerId: string) => string | undefined,
): void {
  // The native DP owner is read exactly once: never inspect owner A and
  // accidentally compare/remove a visual after re-reading owner B.
  let result: ReturnType<typeof inspectBoundVisualDetails>;
  try { result = inspectBoundVisualDetails(visual, binding, inspection); } catch { return; }
  if (result.verdict === "discard") { removeVisual(visual); return; }
  if (result.verdict !== "keep" || !result.ownerId) return;
  if (currentVisualId(result.ownerId) !== visual.id) removeVisual(visual);
}


/** Successful public projection writes belong to the native wrapper, not a
 * game/renderer or entity ID. Weak keys release stopped/replaced wrappers.
 * All writers of a projected property must use this boundary; external resets
 * must invalidate it. This is output reconciliation, never world authority.
 */
const appliedProperties = new WeakMap<object, Map<string, string | number | boolean>>();

export function invalidateEntityProperties(entity: object): void {
  appliedProperties.delete(entity);
}

/** Apply a partial desired property record. Omitted fields are untouched.
 * An unchanged record makes NO native calls, including validity checks.
 * Throws on unavailability/failure so SessionPresentation retains its retry.
 */
export function setEntityProperties(
  entity: Pick<Entity, "isValid" | "setProperty">,
  values: Readonly<Record<string, string | number | boolean>>,
): void {
  let applied = appliedProperties.get(entity);
  const changes = Object.entries(values).filter(([name, value]) => !applied?.has(name) || applied.get(name) !== value);
  if (!changes.length) return;
  if (!entity.isValid) {
    invalidateEntityProperties(entity);
    throw new Error("Property entity unavailable");
  }
  if (!applied) { applied = new Map(); appliedProperties.set(entity, applied); }
  for (const [name, value] of changes) {
    // A native setter can mutate and then throw. Never retain the old value
    // as an acknowledgement, even if the next desired state goes back to it.
    applied.delete(name);
    entity.setProperty(name, value);
    applied.set(name, value);
  }
}
