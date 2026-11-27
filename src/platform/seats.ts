import type { Dimension, Entity, HudElement, HudVisibility, Player, Vector3 } from "@minecraft/server";
import type { Disposable } from "../runtime.ts";
import {
  deferMinecraftEvent, eventDiagnostics, subscribeMinecraftEvent, type MinecraftEventHost,
} from "./events/host.ts";

export interface MinecraftSeatTarget {
  readonly key: string;
  readonly dimension: Dimension;
  readonly position: Vector3;
  readonly yaw: number;
  readonly isIntact: () => boolean;
}

export interface MinecraftSeatOptions {
  /** Dedicated one-rider entity type, owned by one seat manager per world. */
  readonly entityType: string;
  /** Hide the native mount health HUD until the rider leaves the seat. Defaults to false. */
  readonly hideMountHealth?: boolean;
  /** Dimensions to sweep at world load. Later entity loads are checked in any dimension. */
  readonly dimensions?: readonly string[];
}

// Keep the Minecraft entry importable in headless hosts. These are the native enum values.
const horseHealth: HudElement.HorseHealth = 10;
const hideHud: HudVisibility.Hide = 0;
const resetHud: HudVisibility.Reset = 1;

interface Occupant {
  hudRider?: Player;
  readonly entity: Entity;
  readonly isIntact: () => boolean;
  retiring: boolean;
}

/** Create at addon startup, before worldLoad. Mount and release in a writable phase. */
export function createMinecraftSeats(parent: MinecraftEventHost, options: MinecraftSeatOptions) {
  const report = eventDiagnostics(parent);
  const scope = parent.scope.child(undefined, error => report("seats", error));
  const host = { ...parent, scope };
  const { entityType, dimensions = ["overworld", "nether", "the_end"] } = options;
  const occupied = new Map<string, Occupant>();
  const owned = new Set<string>();
  let cleanup: Disposable | undefined;

  function remove(entity: Entity): boolean {
    try {
      if (entity.isValid) entity.remove();
      return true;
    } catch (error) {
      report("seats.remove", error);
      return false;
    }
  }

  function hideMountHealth(occupant: Occupant, player: Player): void {
    if (!options.hideMountHealth) return;
    try {
      const display = player.onScreenDisplay;
      if (display.getHiddenHudElements().includes(horseHealth)) return;
      occupant.hudRider = player;
      display.setHudVisibility(hideHud, [horseHealth]);
    } catch (error) {
      report("seats.hideMountHealth", error);
    }
  }

  function restoreMountHealth(occupant: Occupant): boolean {
    const player = occupant.hudRider;
    if (!player) return true;
    try {
      if (player.isValid) player.onScreenDisplay.setHudVisibility(resetHud, [horseHealth]);
      occupant.hudRider = undefined;
      return true;
    } catch (error) {
      report("seats.restoreMountHealth", error);
      return false;
    }
  }

  function release(key: string): void {
    const occupant = occupied.get(key);
    if (!occupant) return;
    occupant.retiring = true;
    if (remove(occupant.entity) && restoreMountHealth(occupant)) {
      owned.delete(occupant.entity.id);
      occupied.delete(key);
    }
    if (!occupied.size) {
      cleanup?.cancel();
      cleanup = undefined;
    }
  }

  function sweep(): void {
    for (const [key, occupant] of occupied) {
      try {
        const { entity } = occupant;
        if (!occupant.retiring && entity.isValid && occupant.isIntact()
          && entity.getComponent("minecraft:rideable")?.getRiders().length) continue;
      } catch (error) {
        report("seats.check", error);
      }
      release(key);
    }
  }

  function mount(player: Player, target: MinecraftSeatTarget): boolean {
    if (scope.disposed || occupied.has(target.key)) return false;
    try {
      if (!player.isValid || player.dimension.id !== target.dimension.id ||
        player.getComponent("minecraft:riding")?.entityRidingOn || !target.isIntact()) return false;
      cleanup ??= scope.interval(1, sweep);
      const entity = target.dimension.spawnEntity(entityType, target.position, { initialRotation: target.yaw });
      const occupant = { entity, isIntact: target.isIntact, retiring: false };
      occupied.set(target.key, occupant);
      owned.add(entity.id);
      if (entity.getComponent("minecraft:rideable")?.addRider(player)) {
        hideMountHealth(occupant, player);
        return true;
      }
    } catch (error) {
      report("seats.mount", error);
    }
    release(target.key);
    if (!occupied.size) {
      cleanup?.cancel();
      cleanup = undefined;
    }
    return false;
  }

  function removeUnowned(entity: Entity): void {
    if (!owned.has(entity.id)) remove(entity);
  }

  subscribeMinecraftEvent(host, host.world.afterEvents.entityLoad, ({ entity }) => {
    if (entity.typeId === entityType) deferMinecraftEvent(host, () => removeUnowned(entity));
  });
  subscribeMinecraftEvent(host, host.world.afterEvents.worldLoad, () => {
    for (const id of dimensions) {
      try {
        for (const entity of host.world.getDimension(id).getEntities({ type: entityType })) removeUnowned(entity);
      } catch (error) {
        report("seats.recover", error, id);
      }
    }
  });
  scope.use({ cancel: () => {
    for (const occupant of occupied.values()) {
      remove(occupant.entity);
      restoreMountHealth(occupant);
    }
    occupied.clear();
    owned.clear();
    cleanup = undefined;
  } });

  return { mount, release, dispose: () => scope.dispose() };
}
