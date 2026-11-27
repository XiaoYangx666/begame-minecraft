import type { Block, Entity, ExplosionBeforeEvent } from "@minecraft/server";
import type { BlockPosition } from "../resources.ts";
import { subscribeMinecraftEvent, deferMinecraftEvent, type MinecraftEventHost } from "./host.ts";
import { resourceInputKey } from "./input.ts";

export interface ExplosionInterception {
  /** Stable identity of the resource; every block of it must return the same key. */
  readonly key: string;
  /** Runs once per key after the event completes; game-owned writes happen here. */
  readonly destroy: () => void;
}
export type ExplosionResolver = (block: Block) => ExplosionInterception | undefined;

/** Intercept managed blocks and confirm their footprint and sole Anchor before deferred writes. */
export function captureResourceExplosion<T extends {
  readonly point: BlockPosition;
  readonly anchors: readonly Entity[];
  readonly revision?: string;
}>(
  block: Block, namespace: string,
  identify: (block: Block) => T | undefined,
  destroy: (target: T) => void,
): ExplosionInterception | undefined {
  const captured = identify(block);
  if (!captured) return undefined;
  const { dimension, typeId } = block;
  const location = { ...block.location };
  const states = JSON.stringify(block.permutation.getAllStates());
  const { point, revision, anchors } = captured;
  const ambiguous = anchors.length > 1;
  const anchorId = ambiguous ? undefined : anchors[0]?.id;
  return {
    key: resourceInputKey(namespace, dimension.id, point) + ":" + JSON.stringify(ambiguous ? [] : anchorId ?? null),
    destroy: () => {
      if (ambiguous) return;
      const live = dimension.getBlock(location);
      if (!live || live.typeId !== typeId || JSON.stringify(live.permutation.getAllStates()) !== states) return;
      const current = identify(live);
      if (!current || current.point.x !== point.x || current.point.y !== point.y || current.point.z !== point.z
        || current.revision !== revision || current.anchors.length > 1 || current.anchors[0]?.id !== anchorId) return;
      destroy(current);
    },
  };
}

export function createExplosionInterception(host: MinecraftEventHost) {
  const { world, system } = host;
  const reportAddonDiagnostic = host.report;

  /** One world resource caught in a blast, with its game-owned destruction. */




  /**
   * Addon-level coordination only: the sole explosion subscription and the shared
   * interception policy. Game Addons register resolvers; ownership recognition,
   * refund policy, block mechanics and Game stop/clear/destroy stay inside each
   * game's own world resource.
   */
  class ExplosionCoordinator {
    constructor() { host.scope.use({ cancel: () => { this.resolvers.length = 0; this.pending.clear(); } }); }
    private readonly resolvers: ExplosionResolver[] = [];
    private readonly pending = new Set<string>();
    private installed = false;

    register(resolver: ExplosionResolver): void {
      if (host.scope.disposed) throw new Error("Minecraft event host disposed");
      this.resolvers.push(resolver);
    }

    start(): void {
      if (this.installed) return;
      this.installed = true;
      subscribeMinecraftEvent(host, world.beforeEvents.explosion, event => this.intercept(event));
    }

    private intercept(event: ExplosionBeforeEvent): void {
      // Wind charges only push entities; they must never trigger resource interception.
      if (event.source?.typeId === "minecraft:wind_charge_projectile") return;
      try {
        const intercepted = new Map<string, () => void>();
        const remaining: Block[] = [];
        for (const block of event.getImpactedBlocks()) {
          const resource = this.resolve(block);
          if (!resource) { remaining.push(block); continue; }
          if (!intercepted.has(resource.key)) intercepted.set(resource.key, resource.destroy);
        }
        if (intercepted.size === 0) return;
        // Intercepted resources are removed from the vanilla blast and destroyed
        // by their game exactly once, so native empty-loot modules cannot scatter.
        event.setImpactedBlocks(remaining);
        for (const [key, destroy] of intercepted) this.schedule(key, destroy);
      } catch (error) {
        reportAddonDiagnostic("explosion.intercept", error);
      }
    }

    private resolve(block: Block): ExplosionInterception | undefined {
      for (const resolver of this.resolvers) {
        try {
          const resource = resolver(block);
          if (resource) return resource;
        } catch (error) {
          reportAddonDiagnostic("explosion.resolve", error, `block=${block.typeId}`);
        }
      }
      return undefined;
    }

    private schedule(key: string, destroy: () => void): void {
      if (this.pending.has(key)) return;
      this.pending.add(key);
      try {
        deferMinecraftEvent(host, () => {
          try { destroy(); }
          catch (error) { reportAddonDiagnostic("explosion.destroy", error, `resource=${key}`); }
          finally { this.pending.delete(key); }
        });
      } catch (error) {
        this.pending.delete(key);
        throw error;
      }
    }
  }



  const instance = new ExplosionCoordinator();
  return { register: instance.register.bind(instance), start: instance.start.bind(instance) };
}

