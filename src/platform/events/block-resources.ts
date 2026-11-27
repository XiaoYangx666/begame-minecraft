import type { PlayerBreakBlockAfterEvent, PlayerPlaceBlockAfterEvent } from "@minecraft/server";
import { subscribeMinecraftEvent, deferMinecraftEvent, type MinecraftEventHost } from "./host.ts";
import type { NativeModuleDrop } from "./drops.ts";

interface BlockResourceOwner {
  readonly blockTypes: readonly string[];
  readonly boundary: string;
  readonly placed?: (event: PlayerPlaceBlockAfterEvent) => void;
  readonly broken?: (event: PlayerBreakBlockAfterEvent, suppressNativeDrop: () => void) => void;
}
export function createBlockResourceEvents(host: MinecraftEventHost, suppressNativeModuleDrop: (drop: NativeModuleDrop) => void) {
  const { world, system } = host;
  const reportAddonDiagnostic = host.report;



  /** Native event coordination only. Owners retain all resource/reward transactions. */
  class BlockResourceEvents {
    constructor() { host.scope.use({ cancel: () => { this.owners.clear(); } }); }
    private readonly owners = new Map<string, BlockResourceOwner>();
    private started = false;

    register(owner: BlockResourceOwner): void {
      if (host.scope.disposed) throw new Error("Minecraft event host disposed");
      const batch = new Set(owner.blockTypes);
      if (!batch.size || batch.size !== owner.blockTypes.length) throw new Error("Invalid block resource types");
      for (const type of batch) {
        if (this.owners.has(type)) throw new Error("Duplicate block resource owner: " + type);
      }
      for (const type of batch) this.owners.set(type, owner);
    }

    start(): void {
      if (this.started) return;
      this.started = true;
      subscribeMinecraftEvent(host, world.afterEvents.playerBreakBlock, event => {
        if (!event.player) return;
        const typeId = event.brokenBlockPermutation.type.id;
        const owner = this.owners.get(typeId);
        if (!owner?.broken) return;
        const position = { ...event.block.location };
        let suppressed = false;
        let accepting = true;
        try {
          owner.broken(event, () => {
            if (!accepting || suppressed) return;
            suppressed = true;
            suppressNativeModuleDrop({
              dimension: event.dimension, position, typeId, boundary: owner.boundary + ".module-drop",
            });
          });
        } catch (error) { reportAddonDiagnostic(owner.boundary + ".break", error); }
        finally { accepting = false; }
      });
      subscribeMinecraftEvent(host, world.afterEvents.playerPlaceBlock, event => {
        if (!event.player) return;
        const owner = this.owners.get(event.block.typeId);
        if (!owner?.placed) return;
        try { owner.placed(event); }
        catch (error) { reportAddonDiagnostic(owner.boundary + ".place", error); }
      });
    }
  }



  const instance = new BlockResourceEvents();
  return { register: instance.register.bind(instance), start: instance.start.bind(instance) };
}
