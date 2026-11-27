import type { Entity } from "@minecraft/server";
import { subscribeMinecraftEvent, deferMinecraftEvent, type MinecraftEventHost } from "./host.ts";

export type EntityCheckTrigger = "load" | "startup";
export interface EntityHealthRule {
  readonly typeId: string;
  readonly inspect: (entity: Entity, trigger: EntityCheckTrigger) => void;
}
export function createEntityHealthChecks(host: MinecraftEventHost, options: {
  /** Include custom dimensions here; the default scans the three vanilla dimensions. */
  readonly dimensionIds?: () => readonly string[];
} = {}) {
  const { world, system } = host;
  const reportAddonDiagnostic = host.report;




  /** One re-check delay before any health observation may destroy a resource. */
  const DAMAGE_CONFIRM_TICKS = 2;

  /** Addon subscriptions and scheduling only; registered world owners decide repairs/deletion. */
  class EntityHealthChecks {
    constructor() { host.scope.use({ cancel: () => { this.rules.clear(); this.removals.clear(); this.sweeps.clear(); this.suspectedDamage.clear(); } }); }
    private readonly rules = new Map<string, EntityHealthRule>();
    private readonly removals = new Map<string, (entityId: string) => void>();
    private readonly sweeps = new Map<string, () => void>();
    private readonly suspectedDamage = new Set<string>();
    private installed = false;

    register(rule: EntityHealthRule): void {
      if (host.scope.disposed) throw new Error("Minecraft event host disposed");
      if (this.rules.has(rule.typeId)) throw new Error("Duplicate entity health rule: " + rule.typeId);
      this.rules.set(rule.typeId, rule);
    }

    /** A single native entityRemove subscription shared across game-owned Anchor lifecycles.
     * Registration does not grant ownership of health checks or world deletion. */
    registerRemoval(typeId: string, removed: (entityId: string) => void): void {
      if (host.scope.disposed) throw new Error("Minecraft event host disposed");
      if (!typeId || this.removals.has(typeId)) throw new Error("Duplicate entity removal owner: " + typeId);
      this.removals.set(typeId, removed);
    }

    /** Repeated Anchor lifecycle wiring; concrete World still owns resource policy. */
    registerBoard(options: {
      anchorType: string;
      integrity(anchor: Entity): "intact" | "damaged" | "unknown";
      stop(id: string, reason: string): void;
      clear(anchor: Entity): boolean;
    }): void {
      if (host.scope.disposed) throw new Error("Minecraft event host disposed");
      this.registerRemoval(options.anchorType, id => options.stop(id, "anchor-removed"));
      this.register({
        typeId: options.anchorType, inspect: anchor => {
          if (options.integrity(anchor) !== "damaged") return;
          this.confirmDamage(anchor.id, () => anchor.isValid && options.integrity(anchor) === "damaged",
            () => { options.stop(anchor.id, "integrity-damaged"); options.clear(anchor); });
        }
      });
    }

    /** Catalog resources may need inspection even when their controller is missing. */
    registerSweep(id: string, inspect: () => void): void {
      if (host.scope.disposed) throw new Error("Minecraft event host disposed");
      if (this.sweeps.has(id)) throw new Error("Duplicate world health sweep: " + id);
      this.sweeps.set(id, inspect);
    }

    /**
     * Confirm one suspected resource damage before its owner destroys anything.
     *
     * The re-check runs once after a short delay, at most one pending
     * confirmation per identity, so a native event completing in the same tick
     * cannot be mistaken for damage. The caller keeps its own resource rules and
     * diagnostics; a throwing re-check or confirmation is isolated here.
     */
    confirmDamage(identity: string, recheck: () => boolean, confirmed: () => void): void {
      if (host.scope.disposed || this.suspectedDamage.has(identity)) return;
      this.suspectedDamage.add(identity);
      try {
        deferMinecraftEvent(host, () => {
          try {
            if (recheck()) confirmed();
          } catch (error) {
            reportAddonDiagnostic("entity-health.confirm-damage", error, `entity=${identity}`);
          } finally {
            this.suspectedDamage.delete(identity);
          }
        }, DAMAGE_CONFIRM_TICKS);
      } catch (error) {
        // No callback owns this claim when native registration failed.
        this.suspectedDamage.delete(identity);
        throw error;
      }
    }

    start(): void {
      if (this.installed) return;
      this.installed = true;
      subscribeMinecraftEvent(host, world.afterEvents.entityRemove, ({ removedEntityId, typeId }) => {
        const onRemoved = this.removals.get(typeId);
        if (!onRemoved) return;
        // Retire only this Anchor sample before its owner handles teardown.
        try { host.invalidate?.(removedEntityId); } catch (error) { reportAddonDiagnostic("entity-health.invalidate", error); }
        try { onRemoved(removedEntityId); }
        catch (error) { reportAddonDiagnostic("entity-health.remove", error, `type=${typeId} entity=${removedEntityId}`); }
      });
      subscribeMinecraftEvent(host, world.afterEvents.entityLoad, ({ entity }) => {
        const rule = this.rules.get(entity.typeId);
        if (!rule) return;
        // Co-located anchors/blocks may load after their derived visual entity.
        deferMinecraftEvent(host, () => this.inspect(rule, entity, "load"), 2);
      });
      // Native break/removal events handle live resources; no recurring world-wide scan.
      deferMinecraftEvent(host, () => this.sweep(), 4);
    }

    private inspect(rule: EntityHealthRule, entity: Entity, trigger: EntityCheckTrigger): void {
      try {
        if (!entity.isValid || entity.typeId !== rule.typeId
          || !entity.dimension.isChunkLoaded(entity.location)) return;
        rule.inspect(entity, trigger);
      } catch (error) {
        reportAddonDiagnostic("entity-health.inspect", error, `type=${rule.typeId} trigger=${trigger}`);
      }
    }

    private sweep(): void {
      for (const inspect of this.sweeps.values()) {
        try { inspect(); }
        catch (error) { reportAddonDiagnostic("entity-health.sweep", error); }
      }
      for (const dimensionId of options.dimensionIds?.() ?? ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
        for (const rule of this.rules.values()) {
          try {
            const dimension = world.getDimension(dimensionId);
            for (const entity of dimension.getEntities({ type: rule.typeId })) this.inspect(rule, entity, "startup");
          } catch (error) {
            reportAddonDiagnostic("entity-health.dimension", error, `type=${rule.typeId} dimension=${dimensionId}`);
          }
        }
      }
    }
  }



  const instance = new EntityHealthChecks();
  return { register: instance.register.bind(instance), registerRemoval: instance.registerRemoval.bind(instance), registerBoard: instance.registerBoard.bind(instance), registerSweep: instance.registerSweep.bind(instance), confirmDamage: instance.confirmDamage.bind(instance), start: instance.start.bind(instance) };
}

