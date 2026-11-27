import type { MinecraftVector, EntityFacts, PlayerFacts, MinecraftReads, MinecraftEntity, MinecraftPlayer } from "./read.ts";

/** Options for {@link inputRay}. */
export interface InputRayOptions {
  /** Reject players that are sneaking. Defaults to true (hover convention). */
  readonly rejectSneaking?: boolean;
}

/** Common hover input path: reject unavailable/distant players before touching
 * the camera; sneaking players are rejected unless `rejectSneaking` is false.
 * A prediction helper only, never action authorization.
 */
export function inputRay<P extends MinecraftPlayer>(reads: MinecraftReads<P>, player: P,
  entity: MinecraftEntity, range: number, options: InputRayOptions = {}): WorldRay | undefined {
  const facts = reads.player(player);
  if (!withinDistance(facts, reads.entity(entity), range)) return undefined;
  if ((options.rejectSneaking ?? true) && facts.isSneaking) return undefined;
  return playerViewRay(facts);
}
/** 模型空间中的射线；direction 的尺度决定 t 的单位。 */
export interface ModelRay {
  readonly origin: MinecraftVector;
  readonly direction: MinecraftVector;
}

/**
 * 任意朝向的矩形交互表面。
 * axisU / axisV 应互相垂直；halfU / halfV 使用模型单位。
 */
export interface Surface {
  readonly center: MinecraftVector;
  readonly axisU: MinecraftVector;
  readonly axisV: MinecraftVector;
  /** Optional fast path: supplied normal and both axes must be unit length and perpendicular. */
  readonly unitNormal?: MinecraftVector;
  readonly halfU: number;
  readonly halfV: number;
}

export interface SurfaceHit {
  readonly t: number;
  /** 距表面中心沿 axisU 的有符号距离（模型单位）。 */
  readonly u: number;
  /** 距表面中心沿 axisV 的有符号距离（模型单位）。 */
  readonly v: number;
}

/**
 * Ray/rectangle intersection for orthogonal axes. The optional unitNormal on
 * built-in table surfaces avoids recomputing their fixed normal and lengths.
 * A generic surface may omit it and retain the original axis-length semantics.
 */
export function intersectSurface(
  ray: ModelRay,
  surface: Surface,
  maxDistance = Number.POSITIVE_INFINITY
): SurfaceHit | undefined {
  const { axisU, axisV, center } = surface;
  const { origin, direction } = ray;
  // Built-in seat surfaces share a precomputed unit normal; arbitrary surfaces
  // still use the exact cross-product plane of their supplied axes.
  const normal = surface.unitNormal ?? {
    x: axisU.y * axisV.z - axisU.z * axisV.y,
    y: axisU.z * axisV.x - axisU.x * axisV.z,
    z: axisU.x * axisV.y - axisU.y * axisV.x,
  };
  const denominator = direction.x * normal.x + direction.y * normal.y + direction.z * normal.z;
  if (Math.abs(denominator) < 1e-8) return undefined;

  const dx = center.x - origin.x;
  const dy = center.y - origin.y;
  const dz = center.z - origin.z;
  const t = (dx * normal.x + dy * normal.y + dz * normal.z) / denominator;
  if (t <= 0 || t > maxDistance) return undefined;

  // Relative hit point without creating intermediate world/relative vectors.
  const rx = direction.x * t - dx;
  const ry = direction.y * t - dy;
  const rz = direction.z * t - dz;

  let u = rx * axisU.x + ry * axisU.y + rz * axisU.z;
  if (!surface.unitNormal) {
    const uLength = Math.sqrt(axisU.x * axisU.x + axisU.y * axisU.y + axisU.z * axisU.z);
    if (uLength < 1e-8) return undefined;
    u /= uLength;
  }
  if (Math.abs(u) > surface.halfU) return undefined;

  let v = rx * axisV.x + ry * axisV.y + rz * axisV.z;
  if (!surface.unitNormal) {
    const vLength = Math.sqrt(axisV.x * axisV.x + axisV.y * axisV.y + axisV.z * axisV.z);
    if (vLength < 1e-8) return undefined;
    v /= vLength;
  }
  if (Math.abs(v) > surface.halfV) return undefined;
  return { t, u, v };
}


export type WorldRay = ModelRay;

/**
 * Board/model-local displacement -> world-axis displacement (not an absolute position).
 * This is the inverse of worldToModelRay's yaw/Z convention: with entity yaw 0,
 * model +X is world +X and model +Z is world -Z.
 *
 * Units are unchanged. Convert model pixels to blocks at the game layout boundary
 * before passing the result to a native TextPrimitive's attachedTo offset.
 * A TextPrimitive does not inherit the anchor's yaw automatically.
 */
export function modelToWorldOffset(local: MinecraftVector, entityYaw: number): MinecraftVector {
  if (![local.x, local.y, local.z, entityYaw].every(Number.isFinite)) {
    throw new Error("Invalid model offset or entity yaw");
  }
  const angle = entityYaw * Math.PI / 180;
  const c = Math.cos(angle), s = Math.sin(angle);
  return {
    x: local.x * c + local.z * s,
    y: local.y,
    z: local.x * s - local.z * c,
  };
}

/** Camera prediction and action confirmation supply their own explicit facts. */
export function playerViewRay(player: PlayerFacts): WorldRay | undefined {
  if (!player.valid || !player.headLocation || !player.viewDirection) return undefined;
  return { origin: { ...player.headLocation, y: player.headLocation.y + 0.1 }, direction: player.viewDirection };
}

/**
 * World ray -> Bedrock entity model ray. Undo entity yaw, then flip local Z
 * because geometry +Z points toward world -Z when yaw=0.
 * Scale BOTH origin and direction: t remains the distance in world blocks.
 */
export function worldToModelRay(
  entity: EntityFacts,
  worldRay: WorldRay,
  modelUnitsPerBlock: number,
): ModelRay {
  if (!entity.valid || !entity.location || entity.rotationY === undefined) throw new Error("Entity transform unavailable");
  const yaw = entity.rotationY * Math.PI / 180;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const { origin, direction } = worldRay;
  const location = entity.location;
  const dx = origin.x - location.x;
  const dz = origin.z - location.z;
  return {
    origin: {
      x: (dx * c + dz * s) * modelUnitsPerBlock,
      y: (origin.y - location.y) * modelUnitsPerBlock,
      z: (dx * s - dz * c) * modelUnitsPerBlock,
    },
    direction: {
      x: (direction.x * c + direction.z * s) * modelUnitsPerBlock,
      y: direction.y * modelUnitsPerBlock,
      z: (direction.x * s - direction.z * c) * modelUnitsPerBlock,
    },
  };
}


export function withinDistance(a: EntityFacts, b: EntityFacts, distance: number): boolean {
  if (!a.valid || !b.valid || a.dimensionId === undefined || a.dimensionId !== b.dimensionId) return false;
  const x = a.location, y = b.location;
  return !!x && !!y && Math.hypot(x.x-y.x, x.y-y.y, x.z-y.z) <= distance;
}

/** Nearest crossing; games encode row/column into their own protocol. */
export function gridCrossing(u: number, v: number, grid: {
  readonly originU: number; readonly originV: number;
  readonly stepU: number; readonly stepV: number;
  readonly rows: number; readonly cols: number;
  readonly toleranceU: number; readonly toleranceV: number;
}): { row: number; col: number } | undefined {
  const col = Math.round((u - grid.originU) / grid.stepU);
  const row = Math.round((v - grid.originV) / grid.stepV);
  if (!Number.isFinite(row) || !Number.isFinite(col) || row < 0 || col < 0 || row >= grid.rows || col >= grid.cols
    || Math.abs(u - (grid.originU + col * grid.stepU)) > grid.toleranceU
    || Math.abs(v - (grid.originV + row * grid.stepV)) > grid.toleranceV) return undefined;
  // Math.round can return -0 at the origin; normalize it for stable cell keys.
  return { row: row === 0 ? 0 : row, col: col === 0 ? 0 : col };
}
