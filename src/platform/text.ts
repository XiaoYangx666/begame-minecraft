import type { Entity, Player, TextPrimitive, Vector3, RGBA } from "@minecraft/server";
import type { Disposable, RuntimeScope } from "../runtime.ts";
import { PresentationResources } from "../presentation-resources.ts";

export type TextVisibility = "public" | "none" | { readonly players: readonly Player[] };

/**
 * Convert an entity-convention world heading to TextPrimitive rotation.
 * Entity yaw 0 points toward world -Z and +90 toward +X; TextPrimitive yaw
 * has the opposite sign. "upright" faces a viewer along heading; "flat"
 * pitches text onto the table and treats heading as the reader's side
 * (not the plane's vertical normal).
 *
 * This only calculates orientation. The caller supplies position and visibility.
 */
export function textRotationForHeading(heading: number, plane: "upright" | "flat"): Vector3 {
  if (!Number.isFinite(heading)) throw new Error("Invalid text heading");
  const yaw = ((-heading % 360) + 360) % 360;
  return { x: plane === "flat" ? 90 : 0, y: yaw, z: 0 };
}
export interface NativeText {
  readonly value: string;
  readonly at: Vector3;
  readonly color: RGBA;
  readonly scale: number;
  readonly background?: RGBA;
  readonly distance?: number;
  readonly depthTest?: boolean;
  readonly useRotation?: boolean;
  readonly rotation?: Vector3;
  readonly visibility?: TextVisibility;
}
export interface MinecraftTextPort {
  create(at: Vector3, value: string): TextPrimitive;
  add(text: TextPrimitive, anchor: Entity): void;
  /** Handoff only after the table scope has stopped and native release failed. */
  retire?(handle: Disposable): void;
}
type Spec = NativeText & { readonly audience: string; readonly players?: readonly Player[] };
interface Applied { primitive: TextPrimitive; value?: Spec; retiring?: boolean; ready: boolean }
const rgbaEqual = (a: RGBA | undefined, b: RGBA | undefined) => a?.red === b?.red && a?.green === b?.green && a?.blue === b?.blue && a?.alpha === b?.alpha;

/** Scope-owned native surface, driven by existing presentation refreshes. No timer per label. */
export class NativeTextSurface {
  private readonly applied = new Map<string, Applied>();
  private readonly resources: PresentationResources<string, Spec>;
  private readonly report: (error: unknown) => void;
  private readonly anchor: Entity;
  private readonly style: { distance: number; background: RGBA };
  constructor(anchor: Entity, scope: RuntimeScope,
    style: { distance: number; background: RGBA }, report: (error: unknown) => void,
    port: MinecraftTextPort) {
    this.anchor = anchor; this.style = style;
    this.report = error => { try { report(error); } catch { /* diagnostics cannot interrupt release */ } };
    // Capture the map and reporter locally: the acquire closure is owned by
    // PresentationResources while the surface owns the resources. Referencing
    // `this` here creates a surface <-> resources cycle that Bedrock's lazy
    // cycle collector may never reclaim.
    const applied = this.applied;
    const reportError = this.report;
    this.resources = new PresentationResources({
      scope,
      // Recreate on audience identity changes before publishing any new content.
      equal: (old, next) => old.audience === next.audience,
      onError: reportError,
      onReleaseFailed: port.retire ? (_key, handle) => port.retire!(handle) : undefined,
      port: {
        acquire: (key, value) => {
          const text = port.create(value.at, value.value), item: Applied = { primitive: text, ready: false };
          applied.set(key, item);
          try {
            if (!anchor.isValid) throw new Error("Native text anchor unavailable");
            text.attachedTo = anchor;
            // Visibility is installed BEFORE native registration. Empty private sets never get here.
            if (value.players) text.visibleTo = [...value.players];
            text.useRotation = value.useRotation ?? false;
            if (value.rotation) text.rotation = { ...value.rotation };
            text.depthTest = value.depthTest ?? true;
            text.maximumRenderDistance = value.distance ?? style.distance;
            text.backgroundColorOverride = value.background ?? style.background;
            text.color = value.color; text.scale = value.scale;
            port.add(text, anchor); item.value = value; item.ready = true;
          } catch (error) { reportError(error); }
          return {
            cancel: () => {
              item.retiring = true; text.remove();
              if (applied.get(key) === item) applied.delete(key);
            }
          };
        }
      },
    });
  }
  has(key: string): boolean { const item = this.applied.get(key); return !!item?.ready && !item.retiring; }
  get size(): number { return this.applied.size; }
  invalidate(key?: string): void {
    if (key !== undefined) this.resources.invalidate(key);
    else for (const id of this.applied.keys()) this.resources.invalidate(id);
  }
  clear(): boolean {
    if (this.resources.disposed) this.resources.retryRelease();
    else this.resources.sync(new Map());
    return this.applied.size === 0;
  }
  sync(desired: ReadonlyMap<string, NativeText>): boolean {
    if (this.resources.disposed) return desired.size === 0 && this.clear();
    const normalized = new Map<string, Spec>();
    let complete = true;
    for (const [key, spec] of desired) {
      try {
        if (!spec.value || spec.visibility === "none") continue;
        const players = typeof spec.visibility === "object" ? spec.visibility.players.filter(p => p?.isValid) : undefined;
        if (players && !players.length) continue;
        normalized.set(key, {
          ...spec, rotation: spec.rotation ? { ...spec.rotation } : undefined, at: { ...spec.at }, color: { ...spec.color },
          background: spec.background ? { ...spec.background } : undefined, players: players ? [...players] : undefined,
          audience: players ? JSON.stringify(players.map(p => p.id)) : "public"
        });
      } catch (error) {
        complete = false; this.report(error);
        // An unreadable Player wrapper is uncertainty, never a public/empty audience.
        const old = this.applied.get(key)?.value;
        if (old) normalized.set(key, old);
      }
    }
    this.resources.sync(normalized);
    for (const [key, value] of normalized) {
      const item = this.applied.get(key);
      if (!item) { complete = false; continue; }
      if (!item.ready || item.retiring) { complete = false; this.resources.invalidate(key); continue; }
      try {
        if (!this.anchor.isValid) throw new Error("Native text anchor unavailable");
        const old = item.value!, text = item.primitive;
        if (old.players && value.players && (old.players.length !== value.players.length || old.players.some((p, i) => p !== value.players![i]))) text.visibleTo = [...value.players];
        if (old.at.x !== value.at.x || old.at.y !== value.at.y || old.at.z !== value.at.z) text.setLocation(value.at);
        if (old.value !== value.value) text.setText(value.value);
        if (old.scale !== value.scale) text.scale = value.scale;
        if (!rgbaEqual(old.color, value.color)) text.color = value.color;
        if (!rgbaEqual(old.background, value.background)) text.backgroundColorOverride = value.background ?? this.style.background;
        if (old.distance !== value.distance) text.maximumRenderDistance = value.distance ?? this.style.distance;
        if (old.depthTest !== value.depthTest) text.depthTest = value.depthTest ?? true;
        if (old.rotation?.x !== value.rotation?.x || old.rotation?.y !== value.rotation?.y || old.rotation?.z !== value.rotation?.z) text.rotation = value.rotation ?? { x: 0, y: 0, z: 0 };
        if (old.useRotation !== value.useRotation) text.useRotation = value.useRotation ?? false;
        item.value = value;
      } catch (error) { complete = false; this.report(error); this.resources.invalidate(key); }
    }
    return complete && this.applied.size === normalized.size;
  }
  scale(key: string, scale: number): void {
    const item = this.applied.get(key);
    if (!item?.value || item.retiring || this.resources.disposed || item.value.scale === scale) return;
    try { item.primitive.scale = scale; item.value = { ...item.value, scale }; }
    catch (error) { this.report(error); this.resources.invalidate(key); }
  }
}

/** One host-scope retry interval ONLY while stopped table resources await release. */
export function createMinecraftTextPort(scope: RuntimeScope, driver: Omit<MinecraftTextPort, "retire">,
  onError: (error: unknown) => void, options: {
    readonly maxReleaseAttempts?: number;
    /** Diagnostic notification; ownership stays with this host until release/disposal. */
    readonly onReleaseFailed?: (handle: Disposable, error: unknown) => void;
  } = {}): MinecraftTextPort & { retryRetired(): void } {
  const limit = options.maxReleaseAttempts ?? 5;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid text release attempt limit");
  const pending = new Map<Disposable, number>();
  let timer: Disposable | undefined;
  const report = (error: unknown) => { try { onError(error); } catch { /* diagnostics only */ } };
  const stopIfIdle = () => {
    if (![...pending.values()].some(attempts => attempts < limit)) { timer?.cancel(); timer = undefined; }
  };
  const release = (handle: Disposable, attempts: number) => {
    try { handle.cancel(); pending.delete(handle); }
    catch (error) {
      pending.set(handle, attempts + 1); report(error);
      if (attempts + 1 === limit) {
        try { options.onReleaseFailed?.(handle, error); } catch (notification) { report(notification); }
      }
    }
  };
  const start = () => {
    if (!timer) timer = scope.interval(20, () => {
      for (const [handle, attempts] of pending) if (attempts < limit) release(handle, attempts);
      stopIfIdle();
    });
  };
  scope.use({ cancel: () => {
    timer?.cancel(); timer = undefined;
    for (const [handle, attempts] of pending) release(handle, attempts);
    pending.clear();
  } });
  return {
    ...driver,
    retire(handle) {
      if (scope.disposed) throw new Error("Text host disposed; release remains with its original resource");
      // Scheduling must succeed BEFORE accepting ownership from the table.
      start();
      if (!pending.has(handle)) pending.set(handle, 0);
      stopIfIdle();
    },
    retryRetired() {
      if (scope.disposed) throw new Error("Text host disposed");
      if (!pending.size) return;
      start();
      for (const handle of pending.keys()) pending.set(handle, 0);
    },
  };
}
