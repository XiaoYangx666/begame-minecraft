import type { Dimension } from "@minecraft/server";
import { subscribeMinecraftEvent, deferMinecraftEvent, type MinecraftEventHost } from "./host.ts";

export interface NativeModuleDrop {
  readonly dimension: Dimension;
  /** Integer position of the block that was actually broken. */
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  /** The module item type this block may have dropped natively. */
  readonly typeId: string;
  /** Diagnostic boundary tag of the calling game (for example `gomoku.silk-drop`). */
  readonly boundary: string;
}
export function createNativeDropSuppression(host: MinecraftEventHost) {
  const reportAddonDiagnostic = host.report;

  /** One broken world module whose native item must not survive. */


  /**
   * Remove only the native drop of one broken module.
   *
   * Bedrock ignores `minecraft:loot` when Silk Touch breaks a custom block and
   * spawns the module item anyway. This is deliberately not a drop cleanup: it
   * matches one exact type and one single-item stack inside the broken block's own
   * cell, and it never touches a full-resource reward. The native item may appear
   * before or just after the break event, so it inspects immediately and, only
   * when nothing matched, once on the next tick.
   *
   * The break's own module cell was solid until this break, so an unrelated item
   * of the same type can only sit next to it, never inside it. No pre-break
   * snapshot is needed: the position window is the identity.
   */
  function suppressNativeModuleDrop(drop: NativeModuleDrop): void {
    if (host.scope.disposed) return;
    const { dimension, position, typeId, boundary } = drop;
    const center = { x: position.x + 0.5, y: position.y + 0.5, z: position.z + 0.5 };
    const removeOne = (): boolean => {
      for (const item of dimension.getEntities({
        type: "minecraft:item", location: center, maxDistance: 1.1,
      })) {
        if (!item.isValid) continue;
        const at = item.location;
        if (Math.abs(at.x - center.x) > 0.7 || Math.abs(at.y - center.y) > 0.85 ||
          Math.abs(at.z - center.z) > 0.7) continue;
        const stack = item.getComponent("minecraft:item")?.itemStack;
        if (stack?.typeId !== typeId || stack.amount !== 1) continue;
        item.remove();
        return true;
      }
      return false;
    };
    try {
      if (removeOne()) return;
    } catch (error) {
      reportAddonDiagnostic(boundary, error, `block=${typeId}`);
    }
    deferMinecraftEvent(host, () => {
      try { removeOne(); }
      catch (error) {
        reportAddonDiagnostic(boundary + "-delayed", error, `block=${typeId}`);
      }
    });
  }

  return suppressNativeModuleDrop;
}
