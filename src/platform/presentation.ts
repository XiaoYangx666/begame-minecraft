import { invalidateEntityProperties } from "./visual.ts";
import type { RuntimeScope, RuntimePollOptions } from "../runtime.ts";
import type { MinecraftReads, MinecraftPlayer } from "./read.ts";

/** Standard prediction path: source-driven demand + scope interval + explicit
 * native observation. The sample must reconcile output on every fire; cache
 * pure expensive work with scope.memo, never skip retries/continuous feedback.
 */
export function observeMinecraftInput<State, Player extends MinecraftPlayer>(scope: RuntimeScope,
  options: Omit<RuntimePollOptions<State>, "run"> & {
    readonly observe: <T>(callback: (frame: MinecraftReads<Player>) => T) => T;
    readonly sample: (frame: MinecraftReads<Player>, state: State) => void;
  }) {
  return scope.poll({ ...options, run: state => options.observe(frame => options.sample(frame, state)) });
}

/**
 * Structural Bedrock SDK contracts: this module has no runtime dependency on
 * @minecraft/server, so the presentation adapter is headless-testable.
 */
export interface MinecraftOverrideEntity {
  readonly id: string;
  readonly isValid: boolean;
}
export interface MinecraftOverrideViewer<Visual extends MinecraftOverrideEntity> {
  readonly isValid: boolean;
  setPropertyOverrideForEntity(entity: Visual, property: string, value: number): void;
  removePropertyOverrideForEntity(entity: Visual, property: string): void;
  clearPropertyOverridesForEntity(id: string): void;
}
export interface MinecraftPrivatePropertyView<Viewer> {
  readonly player: Viewer;
  readonly value: number;
}

/** One synchronous pass only; keys distinguish reconnect/replacement wrappers. */
function propertyValidity() {
  const checked = new Map<{ readonly isValid: boolean }, boolean>();
  return (source: { readonly isValid: boolean }) => {
    if (!checked.has(source)) checked.set(source, source.isValid);
    return checked.get(source)!;
  };
}

/**
 * Applies private visual/hover property overrides for multiple spectators.
 * Games still calculate their own hit positions; this owns only renderer-side
 * per-player state and cleans it on wrapper replacement, reset or visual loss.
 */
export class PrivateEntityPropertySurface<
  Visual extends MinecraftOverrideEntity,
  Viewer extends MinecraftOverrideViewer<Visual>,
> {
  /** Multiple private fields use the same reconciliation/rebinding policy.
   * Games produce one desired property record per viewer, not one Map and
   * invalidation protocol per property. Missing/zero fields clear old output.
   */
  static group<Visual extends MinecraftOverrideEntity, Viewer extends MinecraftOverrideViewer<Visual>>(
    properties: readonly string[], onError: (error: unknown) => void) {
    const surfaces = new Map(properties.map(property =>
      [property, new PrivateEntityPropertySurface<Visual, Viewer>(property, onError)]));
    const rebindAll = (next: Visual | undefined, valid: (source: MinecraftOverrideEntity | Viewer) => boolean): boolean => {
      if (![...surfaces.values()].some(surface => surface.#boundEntity && surface.#boundEntity !== next)) return true;
      // Clear every old field before an invalid entity's clear-by-ID can erase new fields.
      for (const surface of surfaces.values()) surface.#clear(surface.#boundEntity, valid);
      return [...surfaces.values()].every(surface => surface.size === 0);
    };
    return {
      get size() { let count = 0; for (const surface of surfaces.values()) count += surface.size; return count; },
      clear(entity: Visual | undefined) { const valid = propertyValidity(); for (const surface of surfaces.values()) surface.#clear(entity, valid); },
      dispose() { for (const surface of surfaces.values()) surface.dispose(); },
      reconcile(entity: Visual | undefined, views: ReadonlyMap<string, {
        readonly player: Viewer; readonly values: Readonly<Record<string, number>>;
      }>, force = false) {
        // An invalid entity requires clear-by-ID, which removes every field.
        // Finish all old bindings before writing any replacement properties.
        const valid = propertyValidity();
        if (!rebindAll(entity, valid)) return;
        for (const [property, surface] of surfaces) {
          const desired = new Map<string, MinecraftPrivatePropertyView<Viewer>>();
          for (const [id, view] of views) {
            const value = view.values[property] ?? 0;
            if (value > 0) desired.set(id, { player: view.player, value });
          }
          surface.#reconcile(entity, desired, force, valid);
        }
      },
    };
  }
  readonly #applied = new Map<string, MinecraftPrivatePropertyView<Viewer>>();
  // Private overrides belong to a particular visual, not only a player/value.
  // Retain the original entity so replacement can clear its overrides by ID.
  #boundEntity: Visual | undefined;
  readonly #property: string;
  readonly #onError: (error: unknown) => void;
  constructor(property: string, onError: (error: unknown) => void) {
    this.#property = property;
    this.#onError = onError;
  }

  get size(): number { return this.#applied.size; }

  #clearOne(player: Viewer, entity: Visual | undefined, valid: (source: Visual | Viewer) => boolean): void {
    if (!entity || !valid(player)) return;
    if (valid(entity)) player.removePropertyOverrideForEntity(entity, this.#property);
    else player.clearPropertyOverridesForEntity(entity.id);
  }

  clear(entity: Visual | undefined): void { this.#clear(entity, propertyValidity()); }

  #clear(entity: Visual | undefined, valid: (source: Visual | Viewer) => boolean): void {
    const bound = this.#boundEntity ?? entity;
    for (const [id, { player }] of this.#applied) {
      try { this.#clearOne(player, bound, valid); }
      catch (error) { this.#report(error); continue; }
      this.#applied.delete(id);
    }
    // Keep failed removals attached to their original visual for the next
    // reconciliation. Final scope teardown remains best effort.
    if (this.#applied.size === 0) this.#boundEntity = undefined;
  }

  /** Terminal scope cleanup: try native removal, then release all wrappers. */
  dispose(): void {
    this.clear(this.#boundEntity);
    this.#applied.clear();
    this.#boundEntity = undefined;
  }

  reconcile(entity: Visual | undefined,
    views: ReadonlyMap<string, MinecraftPrivatePropertyView<Viewer>>, force = false): void {
    this.#reconcile(entity, views, force, propertyValidity());
  }

  #reconcile(entity: Visual | undefined, views: ReadonlyMap<string, MinecraftPrivatePropertyView<Viewer>>,
    force: boolean, valid: (source: Visual | Viewer) => boolean): void {
    // All five games call private-surface reconciliation from short-lived
    // cursor loops. With no desired OR previously applied viewers, there is
    // nothing to reconcile and no reason to cross the native entity bridge.
    if (views.size === 0 && this.#applied.size === 0) return;
    // Replacing a visual must clear overrides on the OLD entity before
    // applying them to the NEW one, even when player and value are unchanged.
    if (this.#boundEntity && this.#boundEntity !== entity) {
      this.#clear(this.#boundEntity, valid);
      if (this.#applied.size) return;
    }
    if (!entity || !valid(entity)) {
      this.#clear(entity, valid);
      return;
    }
    for (const [id, old] of this.#applied) {
      const next = views.get(id);
      if (next?.player === old.player && next.value > 0 && valid(old.player)) continue;
      try { this.#clearOne(old.player, entity, valid); }
      catch (error) { this.#report(error); continue; }
      this.#applied.delete(id);
    }
    for (const [id, next] of views) {
      if (!valid(next.player) || next.value <= 0) continue;
      const old = this.#applied.get(id);
      // A failed removal above still owns this slot. Do not lose its wrapper
      // by recording a successful write to a replacement player.
      if (old && old.player !== next.player) continue;
      if (!force && old?.player === next.player && old.value === next.value) continue;
      try {
        next.player.setPropertyOverrideForEntity(entity, this.#property, next.value);
        this.#applied.set(id, next);
      } catch (error) {
        // A native setter may mutate before throwing. Keep the binding for
        // cleanup, but no successful-value acknowledgement for a later diff.
        this.#applied.set(id, { player: next.player, value: NaN });
        this.#report(error);
      }
    }
    // Never retain an entity wrapper when no viewer needs an override.
    this.#boundEntity = this.#applied.size ? entity : undefined;
  }

  #report(error: unknown): void {
    try { this.#onError(error); } catch { /* feedback must not break a committed game */ }
  }
}

/**
 * Recovery-only health probe for an otherwise state-driven SessionPresentation
 * visual surface. Game rules determine *what* to render and the framework's
 * ordinary projection cache determines *when state changed*; this adapter only
 * notices missing/replaced Minecraft entities and explicitly dirty host state.
 *
 * Keep cursor/aim samples separate: they are viewer-local and do not invalidate
 * the authoritative board or replay one-shot presentation cues.
 */
export interface MinecraftVisualRecoveryOptions<Visual extends MinecraftOverrideEntity> {
  readonly getVisual: () => Visual | undefined;
  /** False when the game intentionally has no heavy visual (for example an empty lobby). */
  readonly shouldExist: () => boolean;
  /** Optional game-specific failed/dirty native property or binding condition. */
  readonly needsRepair?: () => boolean;
}

export class MinecraftVisualRecovery<Visual extends MinecraftOverrideEntity> {
  readonly #options: MinecraftVisualRecoveryOptions<Visual>;
  #renderedVisual: Visual | undefined;
  #invalidated = false;

  constructor(options: MinecraftVisualRecoveryOptions<Visual>) {
    this.#options = options;
  }

  /** Suitable as SessionPresentation publicChannel.needsSync. */
  needsSync(surface: "visual" | "hud" | "interaction"): boolean {
    if (surface !== "visual") return false;
    const expected = this.#options.shouldExist();
    // Even a lobby can have an orphan from an interrupted reset. Probe at
    // the configured health interval, not during an extra per-tick loop.
    const visual = this.#options.getVisual();
    // If an entity survived a reset, let the game remove it via its normal
    // render callback; absent visual in an empty lobby is already healthy.
    if (!expected) return this.#invalidated || !!this.#options.needsRepair?.() || visual?.isValid === true;
    if (!visual?.isValid) {
      // A wrapper can become usable again after chunk recovery. Its old
      // acknowledgement cannot survive an observed period of unavailability.
      if (this.#renderedVisual) invalidateEntityProperties(this.#renderedVisual);
      return true;
    }
    return this.#invalidated || !!this.#options.needsRepair?.() || visual.id !== this.#renderedVisual?.id;
  }

  /**
   * Apply the game's existing renderer and remember its successful entity.
   * The callback must return true only after it has applied (or safely
   * scheduled) the requested projection. False/void or a missing required
   * entity keeps the surface dirty for SessionPresentation's retry.
   * An intentional no-visual state returns true after cleanup.
   */
  render(callback: () => boolean): void {
    try {
      // A renderer must explicitly acknowledge completion. A void/early
      // return is not success, even when an old valid entity still exists.
      // For intentional empty lobbies, true acknowledges successful cleanup.
      if (callback() !== true) throw new Error("Minecraft visual render incomplete");
      const expected = this.#options.shouldExist();
      // One native validity read per render: the same wrapper used to answer the
      // post-check and the acknowledgement separately, which costs a host call
      // for every visual on every animated tick.
      const visible = this.#options.getVisual();
      const visual = visible?.isValid === true ? visible : undefined;
      if (expected ? !visual : !!visual) {
        throw new Error(expected
          ? "Minecraft visual render completed without a valid entity"
          : "Minecraft visual cleanup left an unexpected entity");
      }
      this.#renderedVisual = visual;
      this.#invalidated = false;
    } catch (error) {
      this.#invalidated = true;
      // A first render can create a wrapper and apply only a prefix. Retain
      // that binding for later explicit/unavailability invalidation, while
      // keeping successful fields acknowledged for an ordinary retry.
      try { this.#renderedVisual = this.#options.getVisual() ?? this.#renderedVisual; }
      catch { /* preserve the original rendering error */ }
      throw error;
    }
  }

  /** Host signals e.g. an external resource/property reset, without a rule commit. */
  invalidate(): void {
    this.#invalidated = true;
    if (this.#renderedVisual) invalidateEntityProperties(this.#renderedVisual);
    const visual = this.#options.getVisual();
    if (visual) invalidateEntityProperties(visual);
  }
}
