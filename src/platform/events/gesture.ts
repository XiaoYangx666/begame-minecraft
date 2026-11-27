import type { Block, Dimension, Entity, Player, PlayerInteractWithBlockBeforeEvent, Vector3 } from "@minecraft/server";
import { subscribeMinecraftEvent, deferMinecraftEvent, type MinecraftEventHost } from "./host.ts";
import type { BlockInputOwner } from "./block-input.ts";
import { playerViewRay as tableWorldRay, type WorldRay as TableWorldRay } from "../spatial.ts";

export interface BoardBlockGesture {
  /** Shared with cursor input: both paths must claim the exact same board identity. */
  readonly inputKey: (dimensionId: string, point: Vector3) => string;
  readonly reach: number;
  readonly isBoardBlock: (typeId: string) => boolean;
  /**
   * Item type ids that may activate the board in addition to an empty hand.
   * Defaults to none so unrelated item use keeps its native behavior.
   */
  readonly items?: readonly string[];
  readonly anchorAt: (block: Block) => Vector3;
  readonly anchorsAt: (dimension: Dimension, point: Vector3) => readonly Entity[];
  readonly ensureAnchor: (block: Block) => unknown;
  readonly boardFor: (anchor: Entity) => Block | undefined;
  readonly near: (player: Player, anchor: Entity) => boolean;
  readonly interact: (player: Player, block: Block, forceMenu: boolean,
    hitPoint: Vector3, hitFace: string | undefined, hitEye: Vector3, ray: TableWorldRay) => void;
}
export function createBoardBlockGesture(host: MinecraftEventHost) {
  const reportAddonDiagnostic = host.report;

  /**
   * Shared restricted-phase capture for Go, Gomoku and Xiangqi boards.
   * Only read-only target identity and immutable hit geometry are captured.
   * The writable-phase host validates the touched cell before confirm/run.
   */


  function captureBoardBlockGesture(
    event: PlayerInteractWithBlockBeforeEvent,
    options: BoardBlockGesture,
  ): ReturnType<BlockInputOwner["capture"]> {
    const item = event.itemStack;
    if (item && !options.items?.includes(item.typeId)) return undefined;
    if (!options.isBoardBlock(event.block.typeId)) return undefined;
    const block = event.block, dimension = block.dimension, player = event.player;
    let point: Vector3;
    try { point = options.anchorAt(block); }
    catch { return undefined; }
    // Restricted-phase reach is only a conservative pre-filter.
    const reach = options.reach + 2;
    const dx = player.location.x - point.x, dy = player.location.y - point.y, dz = player.location.z - point.z;
    if (dx * dx + dy * dy + dz * dz > reach * reach) return undefined;
    const candidates = options.anchorsAt(dimension, point);
    if (candidates.length > 1) return undefined;
    const captured = candidates[0];
    const position = { ...block.location };
    const forceMenu = player.isSneaking;
    const hitFace = event.blockFace;
    const facts = host.read.player(player);
    const eye = facts.headLocation;
    const ray = tableWorldRay(facts);
    if (!eye || !ray) return undefined;
    const hitEye = { ...eye };
    const capturedRay = { origin: { ...ray.origin }, direction: { ...ray.direction } };
    const hitPoint = {
      x: position.x + event.faceLocation.x,
      y: position.y + event.faceLocation.y, z: position.z + event.faceLocation.z
    };
    const targetKey = options.inputKey(dimension.id, point);
    // Never cancel vanilla input when there is no resource identity to claim.
    if (!targetKey) return undefined;
    return {
      targetKey,
      cancel: true,
      confirm(current) {
        const live = options.anchorsAt(dimension, point);
        if (!captured) {
          if (live.length === 0) options.ensureAnchor(current);
          // Newly recovered identity cannot inherit an already captured gesture.
          return false;
        }
        return captured.isValid && live.length === 1 && live[0].id === captured.id
          && !!options.boardFor(captured) && options.near(player, captured);
      },
      run() {
        const current = dimension.getBlock(position);
        if (current && options.isBoardBlock(current.typeId))
          options.interact(player, current, forceMenu, hitPoint, hitFace, hitEye, capturedRay);
      },
    };
  }

  return captureBoardBlockGesture;
}
