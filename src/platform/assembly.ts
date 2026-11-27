import { inspectAssembly, writeAssembly, clearOwnedAssembly, createRecordedEntity, type BlockPosition } from "./resources.ts";

interface Module<S> { readonly typeId: string; readonly location: BlockPosition; readonly permutation: S }
interface Anchor<D> {
  readonly isValid: boolean; readonly typeId: string; readonly location: BlockPosition; readonly dimension: D;
  getRotation?(): { readonly y: number };
  getDynamicProperty(key: string): unknown;
  setDynamicProperty(key: string, value: string): void;
  remove(): void;
}
interface Dimension<S, B, A> {
  isChunkLoaded(point: BlockPosition): boolean;
  getBlock(point: BlockPosition): B | undefined;
  getEntities(query: { type: string; location: BlockPosition; maxDistance: number }): A[];
  spawnEntity(type: string, point: BlockPosition, options: { initialRotation: number }): A;
  setBlockPermutation(point: BlockPosition, permutation: S): void;
  setBlockType(point: BlockPosition, type: string): void;
}
export interface AssemblyMember extends BlockPosition { readonly cell: number }
type Rotation = 0 | 1 | 2 | 3;

/** Stateless operations used by the concrete World, never a resource registry.
 * Layout, clearance and extra resource retirement remain product policy.
 * Record format intentionally preserves the original version-1 origin record.
 */
export function minecraftAssembly<S, B extends Module<S>, A extends Anchor<D>, D extends Dimension<S, B, A>>(options: {
  readonly blockType: string; readonly entityType: string; readonly recordKey: string;
  /** Default state-key layout, or a type-aware cell reader for authored modules. */
  readonly cellState?: string; readonly rotationState?: string;
  readonly cellOf?: (block: Module<S>) => number | undefined;
  /** Existing resource formats may validate/persist additional fields such as visual yaw. */
  readonly record?: {
    read(anchor: A): BlockPosition | undefined;
    save(anchor: A, origin: BlockPosition, rotation: Rotation): void;
  };
  readonly findAnchors?: (dimension: D, origin: BlockPosition) => A[];
  readonly offsets: readonly { readonly x: number; readonly z: number }[];
  readonly anchorOffset: BlockPosition;
  readonly integrityCells?: readonly number[];
  /** Optional historical debris is cleaned only where current native reads prove ownership. */
  readonly optionalCleanupMembers?: (origin: BlockPosition) => readonly AssemblyMember[];
  readonly cleanupMembers?: (origin: BlockPosition) => readonly AssemblyMember[];
  readonly permutation: (cell: number, rotation: Rotation) => S;
  readonly yaw: (rotation: Rotation) => number;
  readonly clearance: (dimension: D, origin: BlockPosition) => void;
  readonly beforeRemove: (anchor: A) => void;
  readonly onError: (error: unknown) => void;
}) {
  if (!options.cellOf && !options.cellState) throw new Error("Assembly requires a cell reader or state key");
  const report = (error: unknown) => { try { options.onError(error); } catch { /* Diagnostics never own cleanup. */ } };
  const state = (block: Module<S>, key: string | undefined) => block.typeId === options.blockType && key !== undefined
    ? (block.permutation as { getState(key: string): unknown }).getState(key) : undefined;
  const cellOf = (block: Module<S>): number | undefined => {
    const value = options.cellOf ? options.cellOf(block) : state(block, options.cellState);
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < options.offsets.length ? value : undefined;
  };
  const rotationOf = (block: Module<S>): Rotation | undefined => {
    if (!options.rotationState) return 0;
    const value = state(block, options.rotationState);
    return value === 0 || value === 1 || value === 2 || value === 3 ? value : undefined;
  };
  const members = (origin: BlockPosition): AssemblyMember[] => options.offsets.map((p, cell) => ({ x: origin.x+p.x, y: origin.y, z: origin.z+p.z, cell }));
  const originOf = (block: Module<S>): BlockPosition | undefined => {
    const cell = cellOf(block), offset = cell === undefined ? undefined : options.offsets[cell];
    return offset ? { x: block.location.x-offset.x, y: block.location.y, z: block.location.z-offset.z } : undefined;
  };
  const anchorPoint = (origin: BlockPosition): BlockPosition => ({ x: origin.x+options.anchorOffset.x, y: origin.y+options.anchorOffset.y, z: origin.z+options.anchorOffset.z });
  const anchorsAt = (dimension: D, origin: BlockPosition) => options.findAnchors?.(dimension, origin) ?? dimension.getEntities({ type: options.entityType, location: anchorPoint(origin), maxDistance: .05 });
  const record = (anchor: A): BlockPosition | undefined => {
    if (!anchor.isValid || anchor.typeId !== options.entityType) return undefined;
    if (options.record) return options.record.read(anchor);
    const raw = anchor.getDynamicProperty(options.recordKey);
    if (typeof raw !== "string") return undefined;
    const v = JSON.parse(raw);
    if (!v || v.version !== 1 || ![v.x, v.y, v.z].every(Number.isInteger)) return undefined;
    const point = anchorPoint(v);
    return Math.hypot(anchor.location.x-point.x, anchor.location.y-point.y, anchor.location.z-point.z) < .05 ? { x: v.x, y: v.y, z: v.z } : undefined;
  };
  const integrity = (dimension: D, origin: BlockPosition) => {
    let rotation: Rotation | undefined;
    return inspectAssembly(members(origin).filter(p => !options.integrityCells || options.integrityCells.includes(p.cell)),
      p => dimension.isChunkLoaded(p), p => {
        const block = dimension.getBlock(p);
        if (!block) return "unknown";
        if (!options.rotationState) return cellOf(block) === p.cell ? "intact" : "damaged";
        const permutation = block.permutation as { getState(key: string): unknown };
        const cell = options.cellOf ? options.cellOf(block)
          : block.typeId === options.blockType ? permutation.getState(options.cellState!) : undefined;
        if (cell !== p.cell) return "damaged";
        const value = permutation.getState(options.rotationState);
        if (value !== 0 && value !== 1 && value !== 2 && value !== 3) return "damaged";
        if (rotation === undefined) rotation = value;
        return value === rotation ? "intact" : "damaged";
      });
  };
  const boardIntegrity = (anchor: A) => {
    try { const origin = record(anchor); return origin ? integrity(anchor.dimension, origin) : "unknown"; }
    catch { return "unknown" as const; }
  };
  /** Distinguish a loaded anchor with missing/corrupt/drifted identity ("invalid") from unloaded/unreadable ("unknown"). */
  const inspectAnchor = (anchor: A): "intact" | "damaged" | "invalid" | "unknown" => {
    try {
      if (!anchor.isValid || anchor.typeId !== options.entityType) return "unknown";
      if (!anchor.dimension.isChunkLoaded(anchor.location)) return "unknown";
      if (options.record) {
        const origin = options.record.read(anchor);
        return origin ? integrity(anchor.dimension, origin) : "invalid";
      }
      let raw: unknown;
      try { raw = anchor.getDynamicProperty(options.recordKey); } catch { return "unknown"; }
      if (typeof raw !== "string") return "invalid";
      let v: unknown;
      try { v = JSON.parse(raw); } catch { return "invalid"; }
      if (!v || typeof v !== "object") return "invalid";
      const rec = v as { version?: unknown; x?: unknown; y?: unknown; z?: unknown };
      if (rec.version !== 1 || ![rec.x, rec.y, rec.z].every(Number.isInteger)) return "invalid";
      const origin = { x: rec.x as number, y: rec.y as number, z: rec.z as number };
      const point = anchorPoint(origin);
      if (Math.hypot(anchor.location.x - point.x, anchor.location.y - point.y, anchor.location.z - point.z) >= .05) {
        return "invalid";
      }
      return integrity(anchor.dimension, origin);
    } catch { return "unknown"; }
  };
  const boardFor = (anchor: A): B | undefined => {
    try { const origin = record(anchor); return origin && integrity(anchor.dimension, origin) === "intact" ? anchor.dimension.getBlock(origin) : undefined; }
    catch { return undefined; }
  };
  const createAnchor = (dimension: D, origin: BlockPosition, rotation: Rotation) => createRecordedEntity(
    () => dimension.spawnEntity(options.entityType, anchorPoint(origin), { initialRotation: options.yaw(rotation) }),
    anchor => options.record ? options.record.save(anchor, origin, rotation)
      : anchor.setDynamicProperty(options.recordKey, JSON.stringify({ version: 1, ...origin })),
    anchor => anchor.remove(), report);
  const ensureAnchor = (block: B & { readonly dimension: D }): A | undefined => {
    const origin = originOf(block);
    if (!origin || integrity(block.dimension, origin) !== "intact") return undefined;
    const existing = anchorsAt(block.dimension, origin);
    if (existing.length) return existing.length === 1 && record(existing[0]) ? existing[0] : undefined;
    return createAnchor(block.dimension, origin, rotationOf(block)!);
  };
  const place = (dimension: D, origin: BlockPosition, rotation: Rotation): A => {
    if (anchorsAt(dimension, origin).length) throw new Error("此处已有控制实体");
    options.clearance(dimension, origin);
    const undo = writeAssembly(members(origin), p => dimension.getBlock(p)!.permutation,
      p => dimension.setBlockPermutation(p, options.permutation(p.cell, rotation)),
      (p, original) => dimension.setBlockPermutation(p, original), report);
    try {
      if (integrity(dimension, origin) !== "intact" || anchorsAt(dimension, origin).length)
        throw new Error("资源身份创建失败");
      return createAnchor(dimension, origin, rotation);
    } catch (error) { undo(); throw error; }
  };
  const cleanupMembers = options.cleanupMembers ?? members;
  const anchorRotation = (anchor: A): Rotation | undefined => {
    if (!options.rotationState) return 0;
    const yaw = anchor.getRotation?.().y;
    return ([0, 1, 2, 3] as const).find(r => yaw !== undefined && Math.abs(((yaw - options.yaw(r)) % 360 + 540) % 360 - 180) < .05);
  };
  /** A cell number alone does not identify a concrete rotated assembly. */
  const owns = (anchor: A, block: Module<S>): boolean => {
    try {
      const origin = record(anchor), inferred = originOf(block), rotation = anchorRotation(anchor);
      return !!origin && !!inferred && rotation !== undefined && rotationOf(block) === rotation
        && origin.x === inferred.x && origin.y === inferred.y && origin.z === inferred.z;
    } catch { return false; }
  };
  const ownership = (dimension: D, p: AssemblyMember, rotation: Rotation) => {
    const block = dimension.getBlock(p);
    return !block ? "unknown" as const : cellOf(block) === p.cell && rotationOf(block) === rotation ? "owned" as const : "foreign" as const;
  };
  const canClearAnchor = (anchor: A): boolean => {
    const origin = record(anchor), rotation = anchorRotation(anchor);
    if (!origin || rotation === undefined) return false;
    const dimension = anchor.dimension;
    return inspectAssembly(cleanupMembers(origin), p => dimension.isChunkLoaded(p),
      p => ownership(dimension, p, rotation) === "unknown" ? "unknown" : "intact") !== "unknown";
  };
  const clearOptional = (dimension: D, origin: BlockPosition, rotation: Rotation): void => {
    for (const member of options.optionalCleanupMembers?.(origin) ?? []) {
      try {
        if (!dimension.isChunkLoaded(member) || ownership(dimension, member, rotation) !== "owned") continue;
        clearOwnedAssembly([member], p => dimension.isChunkLoaded(p), p => ownership(dimension, p, rotation),
          p => dimension.setBlockType(p, "minecraft:air"), report);
      } catch (error) { report(error); }
    }
  };
  const clearFootprint = (dimension: D, origin: BlockPosition, rotation: Rotation, allowEmpty = false) => clearOwnedAssembly(cleanupMembers(origin),
    p => dimension.isChunkLoaded(p), p => ownership(dimension, p, rotation), p => dimension.setBlockType(p, "minecraft:air"), report, { allowEmpty });
  const clearBoard = (anchor: A): boolean => {
    try {
      const origin = record(anchor), dimension = anchor.dimension, rotation = anchorRotation(anchor);
      if (!origin || rotation === undefined || integrity(dimension, origin) === "unknown") return false;
      // Empty, fully readable footprints may retire their identity too.
      if (!clearFootprint(dimension, origin, rotation, true)) return false;
      clearOptional(dimension, origin, rotation);
      options.beforeRemove(anchor); anchor.remove(); return true;
    } catch (error) { report(error); return false; }
  };
  const clearOrphan = (dimension: D, broken: Module<S>, blast: boolean): boolean => {
    try {
      const origin = originOf(broken), rotation = rotationOf(broken);
      if (!origin || rotation === undefined || anchorsAt(dimension, origin).length) return false;
      const current = dimension.getBlock(broken.location);
      if (!current || (blast ? cellOf(current) !== cellOf(broken) || rotationOf(current) !== rotation : current.typeId === options.blockType || cellOf(current) !== undefined)) return false;
      const cleared = clearFootprint(dimension, origin, rotation);
      if (cleared) clearOptional(dimension, origin, rotation);
      return cleared;
    } catch { return false; }
  };
  return { owns, cellOf, rotationOf, members, originOf, anchorPoint, anchorsAt, record, integrity, boardIntegrity, inspectAnchor, boardFor, ensureAnchor, place, canClearAnchor, clearBoard, clearOrphan };
}
