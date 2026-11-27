import type { Block, PlayerInteractWithBlockBeforeEvent } from "@minecraft/server";
import { subscribeMinecraftEvent, deferMinecraftEvent, type MinecraftEventHost } from "./host.ts";
import type { MinecraftInputGate } from "./input.ts";

interface BlockInputSnapshot {
  readonly dimensionId: string;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly typeId: string;
  /** All readable permutation states, in a stable order. Read failures reject capture. */
  readonly states: string;
}
interface BlockInputCapture {
  /** Resolved resource identity; the shared de-bounce is scoped to it. */
  readonly targetKey: string;
  /** Whether this gesture replaces vanilla behavior for the touched block. */
  readonly cancel: boolean;
  /** Writable phase: prove resource continuity before claiming the gesture. */
  readonly confirm: (block: Block) => boolean;
  /** Writable-phase execution of the already resolved target. */
  readonly run: () => void;
}
export interface BlockInputOwner {
  /** Block types this owner exclusively handles; duplicate registration is reported. */
  readonly blockTypes: readonly string[];
  /**
   * Restricted phase: synchronous type/owner filter, vanilla cancel decision and
   * immutable world facts only, including read-only Anchor identity queries.
   * No Game start, recovery or world write may happen here.
   */
  readonly capture: (event: PlayerInteractWithBlockBeforeEvent) => BlockInputCapture | undefined;
}
export function createBlockInteractionHost(host: MinecraftEventHost, gate: MinecraftInputGate) {
  const { world } = host;
  const reportAddonDiagnostic = host.report;
  const claimTableInput = gate.claim, scheduleTableInput = gate.schedule;

  /** Immutable restricted-phase snapshot of the touched world cell. */


  /** One restricted-phase capture; the owner closes over its own players and hit geometry. */




  function blockStates(block: Block): string {
    return JSON.stringify(Object.entries(block.permutation.getAllStates())
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  }

  function snapshotBlockInput(block: Block): BlockInputSnapshot {
    const location = block.location;
    return {
      dimensionId: block.dimension.id,
      position: { x: Math.floor(location.x), y: Math.floor(location.y), z: Math.floor(location.z) },
      typeId: block.typeId,
      states: blockStates(block),
    };
  }

  /**
   * Re-read the captured cell in the writable phase. A removed, replaced or
   * unreadable block rejects input. Matching cells still require the owner's
   * Anchor identity confirmation; coordinates and states alone are not identity.
   */
  function readCapturedBlock(snapshot: BlockInputSnapshot): Block | undefined {
    try {
      const block = world.getDimension(snapshot.dimensionId).getBlock(snapshot.position);
      if (!block?.isValid || block.typeId !== snapshot.typeId) return undefined;
      if (blockStates(block) !== snapshot.states) return undefined;
      return block;
    } catch {
      return undefined;
    }
  }

  /**
   * The Addon's single `playerInteractWithBlock` boundary for managed world
   * resources. Block types are owned exclusively by one registered game; the host
   * only filters, captures, cancels, de-bounces and defers. Ownership
   * recognition, resource identity, Game activation and interaction stay with the
   * registering game.
   */
  class BlockInteractionHost {
    constructor() { host.scope.use({ cancel: () => { this.owners.clear(); } }); }
    private readonly owners = new Map<string, BlockInputOwner>();
    private installed = false;

    register(owner: BlockInputOwner): void {
      if (host.scope.disposed) throw new Error("Minecraft event host disposed");
      if (owner.blockTypes.length === 0) throw new Error("Block input owner needs at least one block type");
      const types = new Set<string>();
      for (const typeId of owner.blockTypes) {
        if (!typeId) throw new Error("Missing block input type");
        if (types.has(typeId) || this.owners.has(typeId)) {
          throw new Error("Duplicate block input owner: " + typeId);
        }
        types.add(typeId);
      }
      for (const typeId of types) this.owners.set(typeId, owner);
    }

    /** One subscription for every registered owner; start after all games registered. */
    start(): void {
      if (this.installed) return;
      this.installed = true;
      subscribeMinecraftEvent(host, world.beforeEvents.playerInteractWithBlock, (event) => this.dispatch(event));
    }

    private dispatch(event: PlayerInteractWithBlockBeforeEvent): void {
      // Bedrock repeats one physical gesture as multiple key events; only the first is a real action.
      if (!event.isFirstEvent || !event.player) return;
      const owner = this.owners.get(event.block.typeId);
      if (!owner) return;

      let capture: BlockInputCapture | undefined;
      let snapshot: BlockInputSnapshot;
      try {
        capture = owner.capture(event);
        if (!capture) return;
        snapshot = snapshotBlockInput(event.block);
      } catch (error) {
        reportAddonDiagnostic("block-input.capture", error, `block=${event.block.typeId}`);
        return;
      }
      if (capture.cancel) event.cancel = true;

      const player = event.player;
      deferMinecraftEvent(host, () => {
        try {
          if (!player.isValid || player.dimension.id !== snapshot.dimensionId) return;
          const block = readCapturedBlock(snapshot);
          if (!block || !capture.confirm(block)) return;
          if (!claimTableInput(player, capture.targetKey)) return;
          capture.run();
        } catch (error) {
          reportAddonDiagnostic(
            "block-input.dispatch",
            error,
            `block=${snapshot.typeId} player=${player.id}`
          );
        }
      });
    }
  }



  const instance = new BlockInteractionHost();
  return { register: instance.register.bind(instance), start: instance.start.bind(instance) };
}
