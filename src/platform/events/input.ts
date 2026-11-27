import type { Player } from "@minecraft/server";
import type { MinecraftEventHost } from "./host.ts";
import { eventDiagnostics, deferMinecraftEvent } from "./host.ts";
export function resourceInputKey(namespace: string, dimensionId: string, point: { readonly x: number; readonly y: number; readonly z: number }): string {
  return `${namespace}:${dimensionId}:${Math.floor(point.x)},${Math.floor(point.y)},${Math.floor(point.z)}`;
}
export function createMinecraftInputGate(host: MinecraftEventHost) {
  const report = eventDiagnostics(host);
  const claims = new Map<string, number>(); let lastPrune = -1;
  host.scope.use({ cancel: () => claims.clear() });
  return {
    claim(player: Pick<Player, "id">, target: string, tick = host.system.currentTick): boolean {
      if (host.scope.disposed) return false;
      if (!target) throw new Error("Input claim requires a resolved resource identity");
      if (lastPrune !== tick) {
        lastPrune = tick; for (const [key, at] of claims) if (tick - at >= 2) claims.delete(key);
      }
      const key = player.id + "\u0000" + target, last = claims.get(key);
      if (last !== undefined && tick - last < 2) return false;
      claims.set(key, tick); return true;
    },
    schedule(player: Player, action: () => void): void {
      deferMinecraftEvent(host, () => {
        try { if (player?.isValid) action(); }
        catch (error) { report("table-input.dispatch", error, `player=${player.id}`); }
      });
    },
  };
}
export type MinecraftInputGate = ReturnType<typeof createMinecraftInputGate>;
