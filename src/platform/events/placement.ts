import type { Dimension, Entity, Player, Vector3 } from "@minecraft/server";
import { subscribeMinecraftEvent, deferMinecraftEvent, type MinecraftEventHost } from "./host.ts";
import { resourceInputKey, type MinecraftInputGate } from "./input.ts";
type QuarterTurn = 0 | 1 | 2 | 3;
const quarterTurnFromYaw = (yaw: number): QuarterTurn => ((Math.round(yaw / 90) % 4 + 4) % 4) as QuarterTurn;


export function createBoardItemPlacement(host: MinecraftEventHost, gate: MinecraftInputGate, creativeMode: string) {
  const { world, system } = host;
  const reportAddonDiagnostic = host.report;
  const claimTableInput = gate.claim, scheduleTableInput = gate.schedule;
  const policies = new Map<string, Parameters<typeof installBoardItemPlacement>[0]>();
  let started = false;

  /** The World owns placement/rollback; this adapter owns captured native item execution. */
  function installBoardItemPlacement(policy: {
    readonly componentId: string;
    readonly itemType: string;
    readonly namespace: string;
    readonly place: (dimension: Dimension, position: Vector3, rotation: QuarterTurn, player: Player) => Entity | undefined;
    readonly rollback: (entity: Entity) => boolean;
    /** Notification after successful placement and item consumption; cannot undo the resource. */
    readonly placed?: (player: Player, entity: Entity) => void;
    readonly failed: (player: Player, error: unknown) => void;
    readonly rollbackFailed: (player: Player, entity: Entity) => void;
  }): void {
    if (policies.has(policy.componentId)) throw new Error("Duplicate placement component: " + policy.componentId);
    policies.set(policy.componentId, policy);
    if (started) return;
    started = true;
    subscribeMinecraftEvent(host, system.beforeEvents.startup, event => {
      for (const policy of policies.values()) {
        event.itemComponentRegistry.registerCustomComponent(policy.componentId, {
          onUseOn(event) {
            if (event.source?.typeId !== "minecraft:player") return;
            const player = event.source as Player;
            const slot = player.selectedSlotIndex;
            const inventory = player.getComponent("minecraft:inventory")?.container;
            if (!inventory?.isValid) return;
            const capturedItem = inventory.getItem(slot)?.clone();
            if (!capturedItem || capturedItem.typeId !== policy.itemType) return;
            const creative = player.getGameMode() === creativeMode;
            const offsets: Record<string, Vector3> = {
              Up: { x: 0, y: 1, z: 0 }, Down: { x: 0, y: -1, z: 0 },
              North: { x: 0, y: 0, z: -1 }, South: { x: 0, y: 0, z: 1 },
              East: { x: 1, y: 0, z: 0 }, West: { x: -1, y: 0, z: 0 },
            };
            const offset = offsets[event.blockFace];
            if (!offset) return;
            const dimension = event.block.dimension;
            const position = {
              x: event.block.location.x + offset.x,
              y: event.block.location.y + offset.y, z: event.block.location.z + offset.z
            };
            const rotation = quarterTurnFromYaw(player.getRotation().y);
            const key = resourceInputKey(policy.namespace + ":place", dimension.id, position);
            const confirmedItem = () => {
              if (!player.isValid || player.dimension.id !== dimension.id || player.selectedSlotIndex !== slot
                || !inventory.isValid || (player.getGameMode() === creativeMode) !== creative) return undefined;
              const held = inventory.getItem(slot);
              return held && held.amount === capturedItem.amount && held.isStackableWith(capturedItem) ? held : undefined;
            };
            scheduleTableInput(player, () => {
              let resource: Entity | undefined;
              try {
                if (!confirmedItem() || !claimTableInput(player, key)) return;
                resource = policy.place(dimension, position, rotation, player);
                if (!resource) return;
                const held = confirmedItem();
                if (!held) throw new Error("Held item changed during placement");
                if (!creative) {
                  if (held.amount === 1) inventory.setItem(slot);
                  else { held.amount--; inventory.setItem(slot, held); }
                }
              } catch (error) {
                if (resource) {
                  let restored = false;
                  try { restored = policy.rollback(resource); }
                  catch { /* rollbackFailed reports the unresolved resource below */ }
                  if (!restored) policy.rollbackFailed(player, resource);
                }
                policy.failed(player, error);
                return;
              }
              try { policy.placed?.(player, resource); }
              catch (error) { reportAddonDiagnostic("board-placement.notice", error, `item=${policy.itemType}`); }
            });
          },
        });
      }
    });
  }

  return installBoardItemPlacement;
}
