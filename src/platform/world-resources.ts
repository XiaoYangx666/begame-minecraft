import type { Block, Dimension, Entity, PlayerBreakBlockAfterEvent, PlayerPlaceBlockAfterEvent } from "@minecraft/server";
import type { BlockPosition } from "./resources.ts";
import {
  inspectBoundVisual,
  nearbyVisuals,
  neighborhoodChunksLoaded,
  ownsVisual,
  removeVisual,
  visualOwnerId,
  type VisualBinding,
  type VisualInspection,
} from "./visual.ts";
import { eventDiagnostics, type MinecraftEventHost } from "./events/host.ts";
import type { createBlockResourceEvents } from "./events/block-resources.ts";
import { captureResourceExplosion, type createExplosionInterception, type ExplosionResolver } from "./events/explosion.ts";
import type { createEntityHealthChecks, EntityCheckTrigger } from "./events/health.ts";

/**
 * Physical world resource health status:
 * - "intact": loaded and structurally valid.
 * - "damaged": loaded with valid identity, but owned blocks are missing/broken.
 * - "invalid": loaded, but identity/ownership record is missing, corrupt, or drifted;
 *   only the entity itself may be retired, never surrounding blocks.
 * - "unknown": unloaded chunk or transient read failure; never authorizes deletion.
 */
export type WorldResourceStatus = "intact" | "damaged" | "invalid" | "unknown";

export type BlockReconcileResult =
  | { readonly status: "unmanaged" | "unknown" | "ambiguous" | "damaged" | "orphan-damaged" }
  | { readonly status: "intact" | "recovered"; readonly anchor: Entity };

export type BlockModuleSnapshot = Pick<Block, "typeId" | "location" | "permutation">;

export interface DerivedVisualSpec {
  readonly typeId: string;
  readonly binding: VisualBinding;
  readonly anchorTypes: readonly string[];
  /** Return the visual entity id currently tracked by a live Game for this owner, or undefined if dormant. */
  readonly activeVisualId: (ownerId: string) => string | undefined;
  readonly rotationTolerance?: number;
  /** Optional hook when the visual is confirmed valid and owned (replaces activeVisualId pruning). */
  readonly onKeep?: (visual: Entity, trigger: EntityCheckTrigger) => void;
  /** Optional override when a game needs full custom inspection logic on load/startup. */
  readonly inspect?: (visual: Entity, trigger: EntityCheckTrigger) => void;
}

export interface AuxiliaryEntitySpec {
  readonly typeId: string;
  readonly ownerKey: string;
  readonly bindRadius: number;
  readonly anchorTypes: readonly string[];
  /** Optional inspection when the owning Anchor is loaded and valid. */
  readonly inspectOwned?: (entity: Entity, anchor: Entity, trigger: EntityCheckTrigger) => void;
}

export interface WorldResourceSpec {
  readonly id: string;
  readonly blockTypes: readonly string[];
  readonly anchorTypes: readonly string[];
  readonly inspectAnchor: (anchor: Entity) => WorldResourceStatus;
  /** Stop any running session. Throw if it cannot be stopped safely. Must be idempotent. */
  readonly stopRuntime: (anchorId: string, reason: string) => void;
  /** Called only on confirmed permanent destruction (never on entityRemove). */
  readonly beforeDestroy?: (anchorId: string, reason: string) => void;
  /** Read-only preflight when clearAnchor needs more evidence than inspectAnchor covers. */
  readonly canClearAnchor?: (anchor: Entity) => boolean;
  /** Clear the Anchor and its proven owned blocks. */
  readonly clearAnchor: (anchor: Entity) => boolean;
  /** Optional custom retirement for an "invalid" Anchor (defaults to invalidate + anchor.remove()). */
  readonly removeInvalidAnchor?: (anchor: Entity) => void;
  /** Optional hook after an Anchor passes load/startup inspection (e.g. dormant snapshot validation). */
  readonly onAnchorLoaded?: (anchor: Entity, trigger: EntityCheckTrigger) => void;
  /** Optional hook after stopRuntime when native entityRemove fires. */
  readonly onAnchorRemoved?: (anchorId: string) => void;
  readonly onBlockPlaced?: (event: PlayerPlaceBlockAfterEvent) => void;
  readonly onBlockBroken?: (event: PlayerBreakBlockAfterEvent, suppressNativeDrop: () => void) => void;
  readonly resolveExplosion?: ExplosionResolver;
  /** Optional Block -> Assembly -> Anchor reconciliation (recover missing anchor or report damaged blocks). */
  readonly reconcileBlock?: (block: Block) => BlockReconcileResult;
  readonly visuals?: readonly Omit<DerivedVisualSpec, "anchorTypes">[];
  readonly auxiliaries?: readonly Omit<AuxiliaryEntitySpec, "anchorTypes">[];
}

export interface WorldResourceManagerDeps {
  readonly blockResources: ReturnType<typeof createBlockResourceEvents>;
  readonly explosions: ReturnType<typeof createExplosionInterception>;
  readonly health: ReturnType<typeof createEntityHealthChecks>;
  readonly resolveEntity: (id: string) => Entity | undefined;
}

export interface DestroyAnchorOptions {
  readonly reason?: string;
  /** A break event must still find physical damage. An explicit delete or blast can clear an intact resource. */
  readonly requireDamaged?: boolean;
}

export interface WorldResourceManager {
  registerResource(spec: WorldResourceSpec): void;
  registerVisual(spec: DerivedVisualSpec): void;
  registerAuxiliary(spec: AuxiliaryEntitySpec): void;
  /** Schedule delayed confirmation for a suspected damaged/invalid Anchor (used by active runtimes). */
  reportSuspectedDamage(anchor: Entity, reason?: string): void;
  /** Clear a currently verified resource. Invalid anchors are retired by health confirmation only. */
  destroyAnchor(anchor: Entity, options?: DestroyAnchorOptions): boolean;
  /** Block -> Assembly -> Anchor inspection/recovery entry point for a concrete world block. */
  reconcileBlock(block: Block): BlockReconcileResult;
  /** Start all underlying event coordinators (idempotent). */
  start(): void;
}

export interface AssemblyResourceOptions {
  readonly id: string;
  readonly blockType: string;
  readonly anchorType: string;
  readonly creativeMode: string;
  readonly resource: {
    owns(anchor: Entity, block: BlockModuleSnapshot): boolean;
    originOf(block: BlockModuleSnapshot): BlockPosition | undefined;
    anchorPoint(origin: BlockPosition): BlockPosition;
    anchorsAt(dimension: Dimension, origin: BlockPosition): readonly Entity[];
    boardIntegrity(anchor: Entity): "intact" | "damaged" | "unknown";
    inspectAnchor?(anchor: Entity): WorldResourceStatus;
    canClearAnchor?(anchor: Entity): boolean;
    ensureAnchor?(block: Block): Entity | undefined;
    clearBoard(anchor: Entity): boolean;
    clearOrphan(dimension: Dimension, broken: BlockModuleSnapshot, blast: boolean): boolean;
  };
  readonly stopRuntime: (anchorId: string, reason: string) => void;
  readonly beforeDestroy?: (anchorId: string, reason: string) => void;
  readonly reward: (dimension: Dimension, origin: BlockPosition) => void;
  readonly visuals?: readonly Omit<DerivedVisualSpec, "anchorTypes">[];
  readonly auxiliaries?: readonly Omit<AuxiliaryEntitySpec, "anchorTypes">[];
}

/**
 * Standard WorldResourceSpec builder for minecraftAssembly-backed boards.
 * Games supply their assembly, stop/economy hooks, reward policy, and derived entities;
 * break, explosion, silk-touch suppression, and integrity wiring stay unified here.
 */
export function assemblyWorldResource(options: AssemblyResourceOptions): WorldResourceSpec {
  const { resource } = options;
  const inspectAnchor = (anchor: Entity): WorldResourceStatus => {
    try {
      if (anchor.dimension.getEntities({ type: options.anchorType, location: anchor.location, maxDistance: 0.1 })
        .some(peer => peer.isValid && peer.id !== anchor.id)) return "unknown";
    } catch { return "unknown"; }
    return resource.inspectAnchor ? resource.inspectAnchor(anchor) : resource.boardIntegrity(anchor);
  };

  const destroyFromBlock = (
    dimension: Dimension,
    broken: BlockModuleSnapshot,
    owners: readonly Entity[],
    blast: boolean,
  ): boolean => {
    if (owners.length > 1) return false;
    const owner = owners[0];
    if (!owner) return resource.clearOrphan(dimension, broken, blast);
    return resource.owns(owner, broken) && (boundDestroy?.(owner, {
      reason: blast ? "explosion" : "block-broken", requireDamaged: !blast,
    }) ?? false);
  };

  let boundDestroy: WorldResourceManager["destroyAnchor"] | undefined;
  let boundReport: ((anchor: Entity, reason?: string) => void) | undefined;

  return {
    id: options.id,
    blockTypes: [options.blockType],
    anchorTypes: [options.anchorType],
    inspectAnchor,
    stopRuntime: options.stopRuntime,
    beforeDestroy: options.beforeDestroy,
    canClearAnchor: resource.canClearAnchor,
    clearAnchor: resource.clearBoard,
    visuals: options.visuals,
    auxiliaries: options.auxiliaries,
    reconcileBlock: block => {
      if (block.typeId !== options.blockType) return { status: "unmanaged" };
      const origin = resource.originOf(block);
      if (!origin) return { status: "unmanaged" };
      const owners = resource.anchorsAt(block.dimension, origin);
      if (owners.length > 1) return { status: "ambiguous" };
      if (owners.length === 1) {
        const owner = owners[0];
        const status = inspectAnchor(owner);
        if (status === "intact") return { status: "intact", anchor: owner };
        if (status === "unknown") return { status: "unknown" };
        boundReport?.(owner);
        return { status: "damaged" };
      }
      if (!resource.ensureAnchor) return { status: "orphan-damaged" };
      try {
        const recovered = resource.ensureAnchor(block);
        if (recovered?.isValid) return { status: "recovered", anchor: recovered };
      } catch {
        return { status: "unknown" };
      }
      return { status: "orphan-damaged" };
    },
    onBlockBroken: (event, suppress) => {
      const broken: BlockModuleSnapshot = {
        typeId: event.brokenBlockPermutation.type.id,
        location: { ...event.block.location },
        permutation: event.brokenBlockPermutation,
      };
      const origin = resource.originOf(broken);
      if (!origin) return;
      const survival = event.player.getGameMode() !== options.creativeMode;
      const current = event.dimension.getBlock(broken.location);
      if (current && current.typeId !== options.blockType
        && destroyFromBlock(event.dimension, broken, resource.anchorsAt(event.dimension, origin), false) && survival) {
        options.reward(event.dimension, origin);
      }
      if (survival && event.itemStackBeforeBreak?.getComponent("minecraft:enchantable")?.getEnchantment("silk_touch")) {
        suppress();
      }
    },
    resolveExplosion: block => captureResourceExplosion(block, options.id + ":blast", live => {
      if (live.typeId !== options.blockType) return undefined;
      const origin = resource.originOf(live);
      return origin && {
        point: resource.anchorPoint(origin), origin, anchors: resource.anchorsAt(live.dimension, origin), block: live,
      };
    }, ({ origin, anchors, block: live }) => {
      if (destroyFromBlock(live.dimension, live, anchors, true)) options.reward(live.dimension, origin);
    }),
    // Internal hooks populated by registerResource so break/explosion/reconcile share manager coordination.
    ...({
      _bindDestroy(fn: WorldResourceManager["destroyAnchor"]) { boundDestroy = fn; },
      _bindReport(fn: (anchor: Entity, reason?: string) => void) { boundReport = fn; },
    }),
  };
}

/**
 * Unified Minecraft world resource coordinator.
 *
 * Owns no world-wide catalog or GameSession state. Reuses the host's existing
 * block, explosion, and health event coordinators to enforce:
 * - stopRuntime -> beforeDestroy -> derived/auxiliary cleanup -> clearAnchor ordering
 * - delayed damage/orphan confirmation with dedup
 * - safe orphan visual & auxiliary cleanup when neighborhood chunks are loaded
 * - strict separation between "invalid/damaged" and "unknown" (unloaded/unreadable)
 */
export function createWorldResourceManager(
  host: MinecraftEventHost,
  deps: WorldResourceManagerDeps,
): WorldResourceManager {
  const report = eventDiagnostics(host);
  const byAnchorType = new Map<string, WorldResourceSpec>();
  const byBlockType = new Map<string, WorldResourceSpec>();
  const visualsByAnchorType = new Map<string, DerivedVisualSpec[]>();
  const auxiliariesByAnchorType = new Map<string, AuxiliaryEntitySpec[]>();
  const destroying = new Set<string>();

  host.scope.use({
    cancel: () => {
      byAnchorType.clear();
      byBlockType.clear();
      visualsByAnchorType.clear();
      auxiliariesByAnchorType.clear();
    },
  });

  function ensureLive(): void {
    if (host.scope.disposed) throw new Error("WorldResourceManager disposed");
  }

  function cleanupDerivedForAnchor(anchor: Entity): void {
    if (!anchor.isValid) return;
    const visuals = visualsByAnchorType.get(anchor.typeId);
    if (visuals) {
      for (const spec of visuals) {
        try {
          for (const visual of nearbyVisuals(anchor, spec.binding, [spec.typeId])) {
            if (ownsVisual(visual, spec.binding, anchor.id)) removeVisual(visual);
          }
        } catch (error) {
          report("world-resources.cleanup-visual", error, `anchor=${anchor.id} visual=${spec.typeId}`);
        }
      }
    }
    const auxiliaries = auxiliariesByAnchorType.get(anchor.typeId);
    if (auxiliaries) {
      for (const spec of auxiliaries) {
        try {
          if (!neighborhoodChunksLoaded(anchor.dimension, anchor.location, spec.bindRadius)) continue;
          for (const entity of anchor.dimension.getEntities({
            type: spec.typeId,
            location: anchor.location,
            maxDistance: spec.bindRadius,
          })) {
            if (!entity.isValid) continue;
            try {
              if (entity.getDynamicProperty(spec.ownerKey) === anchor.id) entity.remove();
            } catch (error) {
              report("world-resources.cleanup-auxiliary-entity", error, `anchor=${anchor.id} aux=${entity.id}`);
            }
          }
        } catch (error) {
          report("world-resources.cleanup-auxiliary", error, `anchor=${anchor.id} aux=${spec.typeId}`);
        }
      }
    }
  }

  function executeAnchorDestruction(spec: WorldResourceSpec, anchor: Entity, status: "intact" | "damaged" | "invalid", reason: string): boolean {
    const id = anchor.id;
    try { spec.stopRuntime(id, reason); }
    catch (error) {
      report("world-resources.stop-runtime", error, `id=${id} reason=${reason}`);
      return false;
    }
    try { spec.beforeDestroy?.(id, reason); }
    catch (error) {
      report("world-resources.before-destroy", error, `id=${id} reason=${reason}`);
      return false;
    }
    cleanupDerivedForAnchor(anchor);
    if (status === "invalid") {
      try {
        if (spec.removeInvalidAnchor) {
          spec.removeInvalidAnchor(anchor);
        } else {
          try { host.invalidate?.(id); } catch { /* best-effort */ }
          if (anchor.isValid) anchor.remove();
        }
        return true;
      } catch (error) {
        report("world-resources.remove-invalid-anchor", error, `id=${id}`);
        return false;
      }
    }
    try {
      const cleared = spec.clearAnchor(anchor);
      if (cleared) {
        try { host.invalidate?.(id); } catch { /* best-effort */ }
      }
      return cleared;
    } catch (error) {
      report("world-resources.clear-anchor", error, `id=${id}`);
      return false;
    }
  }

  function inspectAndDestroy(anchor: Entity, mode: "explicit" | "damaged" | "health", reason?: string): boolean {
    if (host.scope.disposed || !anchor?.isValid) return false;
    const spec = byAnchorType.get(anchor.typeId);
    const id = anchor.id;
    if (!spec || destroying.has(id)) return false;
    destroying.add(id);
    try {
      const status = spec.inspectAnchor(anchor);
      if (status === "unknown" || !anchor.isValid) return false;
      if (status === "invalid" && mode !== "health") return false;
      if (status === "intact" && mode !== "explicit") return false;
      if (status !== "invalid" && spec.canClearAnchor?.(anchor) === false) return false;
      const finalReason = reason ?? (mode === "health"
        ? status === "invalid" ? "anchor-invalid" : "integrity-damaged"
        : "resource-destroyed");
      return executeAnchorDestruction(spec, anchor, status, finalReason);
    } catch (error) {
      report("world-resources.inspect-destruction", error, `id=${id}`);
      return false;
    } finally {
      destroying.delete(id);
    }
  }

  function scheduleAnchorConfirmation(anchor: Entity, reason?: string): void {
    if (!anchor.isValid) return;
    const id = anchor.id;
    deps.health.confirmDamage(
      "anchor:" + id,
      () => anchor.isValid,
      () => { inspectAndDestroy(anchor, "health", reason); },
    );
  }

  function registerVisual(spec: DerivedVisualSpec): void {
    ensureLive();
    for (const anchorType of spec.anchorTypes) {
      let list = visualsByAnchorType.get(anchorType);
      if (!list) { list = []; visualsByAnchorType.set(anchorType, list); }
      list.push(spec);
    }
    const anchorSet = new Set(spec.anchorTypes);
    const baseInspection: VisualInspection = {
      visualTypeFor: ownerTypeId => anchorSet.has(ownerTypeId) ? spec.typeId : undefined,
      resolveOwner: deps.resolveEntity,
      rotationTolerance: spec.rotationTolerance,
    };
    const orphanInspection: VisualInspection = {
      ...baseInspection,
      discardWhenOwnerMissing: true,
    };

    deps.health.register({
      typeId: spec.typeId,
      inspect: (visual, trigger) => {
        if (spec.inspect) {
          spec.inspect(visual, trigger);
          return;
        }
        if (!visual.isValid) return;
        const ownerId = visualOwnerId(visual, spec.binding);
        if (ownerId === null) return; // unreadable DP -> unknown
        const verdict = inspectBoundVisual(visual, spec.binding, baseInspection);
        if (verdict === "discard") {
          removeVisual(visual);
          return;
        }
        if (verdict === "keep" && ownerId) {
          if (spec.onKeep) spec.onKeep(visual, trigger);
          else if (spec.activeVisualId(ownerId) !== visual.id) removeVisual(visual);
          return;
        }
        // Verdict is "unknown" with a readable ownerId: check if the owner is positively missing
        // while the visual's bindDistance neighborhood is fully loaded, and confirm after delay.
        if (ownerId && inspectBoundVisual(visual, spec.binding, orphanInspection) === "discard") {
          deps.health.confirmDamage(
            "visual:" + visual.id,
            () => visual.isValid && inspectBoundVisual(visual, spec.binding, orphanInspection) === "discard",
            () => { removeVisual(visual); },
          );
        }
      },
    });
  }

  function inspectAuxiliaryState(entity: Entity, spec: AuxiliaryEntitySpec, anchorSet: ReadonlySet<string>): {
    readonly status: "owned" | "orphan" | "unknown";
    readonly anchor?: Entity;
  } {
    if (!entity.isValid) return { status: "unknown" };
    let ownerRaw: unknown;
    try { ownerRaw = entity.getDynamicProperty(spec.ownerKey); }
    catch { return { status: "unknown" }; }
    if (typeof ownerRaw !== "string" || ownerRaw.length === 0) return { status: "orphan" };
    let anchor: Entity | undefined;
    try { anchor = deps.resolveEntity(ownerRaw); }
    catch { return { status: "unknown" }; }
    if (!anchor?.isValid) {
      return neighborhoodChunksLoaded(entity.dimension, entity.location, spec.bindRadius)
        ? { status: "orphan" }
        : { status: "unknown" };
    }
    if (!anchorSet.has(anchor.typeId)) return { status: "orphan" };
    if (anchor.dimension.id !== entity.dimension.id) return { status: "orphan" };
    const dist = Math.hypot(
      anchor.location.x - entity.location.x,
      anchor.location.y - entity.location.y,
      anchor.location.z - entity.location.z,
    );
    if (dist > spec.bindRadius) return { status: "orphan" };
    return { status: "owned", anchor };
  }

  function registerAuxiliary(spec: AuxiliaryEntitySpec): void {
    ensureLive();
    for (const anchorType of spec.anchorTypes) {
      let list = auxiliariesByAnchorType.get(anchorType);
      if (!list) { list = []; auxiliariesByAnchorType.set(anchorType, list); }
      list.push(spec);
    }
    const anchorSet = new Set(spec.anchorTypes);
    deps.health.register({
      typeId: spec.typeId,
      inspect: (entity, trigger) => {
        const result = inspectAuxiliaryState(entity, spec, anchorSet);
        if (result.status === "owned" && result.anchor) {
          spec.inspectOwned?.(entity, result.anchor, trigger);
          return;
        }
        if (result.status === "orphan") {
          deps.health.confirmDamage(
            "aux:" + entity.id,
            () => entity.isValid && inspectAuxiliaryState(entity, spec, anchorSet).status === "orphan",
            () => {
              try { if (entity.isValid) entity.remove(); }
              catch (error) { report("world-resources.remove-orphan-auxiliary", error, `id=${entity.id}`); }
            },
          );
        }
      },
    });
  }

  function registerResource(spec: WorldResourceSpec): void {
    ensureLive();
    for (const anchorType of spec.anchorTypes) {
      if (byAnchorType.has(anchorType)) throw new Error("Duplicate world resource anchor owner: " + anchorType);
    }
    for (const anchorType of spec.anchorTypes) byAnchorType.set(anchorType, spec);
    for (const blockType of spec.blockTypes) byBlockType.set(blockType, spec);

    const hooks = spec as {
      _bindDestroy?: (fn: WorldResourceManager["destroyAnchor"]) => void;
      _bindReport?: (fn: (anchor: Entity, reason?: string) => void) => void;
    };
    hooks._bindDestroy?.(destroyAnchor);
    hooks._bindReport?.((anchor, reason) => reportSuspectedDamage(anchor, reason));

    if (spec.blockTypes.length > 0 && (spec.onBlockBroken || spec.onBlockPlaced)) {
      deps.blockResources.register({
        blockTypes: spec.blockTypes,
        boundary: spec.id,
        broken: spec.onBlockBroken,
        placed: spec.onBlockPlaced,
      });
    }
    if (spec.resolveExplosion) {
      deps.explosions.register(spec.resolveExplosion);
    }

    for (const anchorType of spec.anchorTypes) {
      deps.health.registerRemoval(anchorType, id => {
        try { if (!destroying.has(id)) spec.stopRuntime(id, "anchor-removed"); }
        catch (error) { report("world-resources.removal-stop", error, `type=${anchorType} id=${id}`); }
        try { spec.onAnchorRemoved?.(id); }
        catch (error) { report("world-resources.removal-hook", error, `type=${anchorType} id=${id}`); }
      });
      deps.health.register({
        typeId: anchorType,
        inspect: (anchor, trigger) => {
          const status = spec.inspectAnchor(anchor);
          if (status === "damaged" || status === "invalid") {
            scheduleAnchorConfirmation(anchor);
            return;
          }
          if (status === "intact") {
            spec.onAnchorLoaded?.(anchor, trigger);
          }
        },
      });
    }

    if (spec.visuals) {
      for (const visual of spec.visuals) {
        registerVisual({ ...visual, anchorTypes: spec.anchorTypes });
      }
    }
    if (spec.auxiliaries) {
      for (const aux of spec.auxiliaries) {
        registerAuxiliary({ ...aux, anchorTypes: spec.anchorTypes });
      }
    }
  }

  function reportSuspectedDamage(anchor: Entity, reason?: string): void {
    if (host.scope.disposed || !anchor?.isValid) return;
    const spec = byAnchorType.get(anchor.typeId);
    if (!spec) return;
    const status = spec.inspectAnchor(anchor);
    if (status === "damaged" || status === "invalid") {
      scheduleAnchorConfirmation(anchor, reason);
    }
  }

  function destroyAnchor(anchor: Entity, options: DestroyAnchorOptions = {}): boolean {
    return inspectAndDestroy(anchor, options.requireDamaged ? "damaged" : "explicit", options.reason);
  }

  function reconcileBlock(block: Block): BlockReconcileResult {
    if (host.scope.disposed || !block?.isValid) return { status: "unknown" };
    const spec = byBlockType.get(block.typeId);
    if (!spec?.reconcileBlock) return { status: "unmanaged" };
    try {
      return spec.reconcileBlock(block);
    } catch (error) {
      report("world-resources.reconcile-block", error, `block=${block.typeId}`);
      return { status: "unknown" };
    }
  }

  function start(): void {
    deps.blockResources.start();
    deps.explosions.start();
    deps.health.start();
  }

  return Object.freeze({
    registerResource,
    registerVisual,
    registerAuxiliary,
    reportSuspectedDamage,
    destroyAnchor,
    reconcileBlock,
    start,
  });
}
