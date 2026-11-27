/** Hit arbitration on native nearby-entity query results. No world-state cache. */
const SAME_TARGET_DISTANCE_EPSILON = 1e-4;
export interface CursorTarget {
  /** 0: visible surface, 1: proximity fallback. */
  readonly rank: 0 | 1;
  readonly distance: number;
  /**
   * Resource identity of the resolved target, used for one-gesture input
   * de-duplication. Defaults to the candidate entity id, so a game only sets it
   * when another input path of the same gesture must share the same claim.
   */
  readonly key?: string;
  readonly execute: () => void;
}
export type CursorResolver<P, E> = (player: P, entity: E) => CursorTarget | undefined;

export class CursorRouter<P, E extends { readonly id: string; readonly typeId: string }> {
  private readonly resolvers = new Map<string, CursorResolver<P, E>>();

  /** Each game registers once per entity type, not per physical table/board. */
  register(typeId: string, resolver: CursorResolver<P, E>): void {
    if (!typeId) throw new Error("Missing cursor entity type");
    // Two owners for one entity type would make the winning input depend on
    // registration order, so a conflict is reported at install time.
    if (this.resolvers.has(typeId)) throw new Error("Duplicate cursor resolver: " + typeId);
    this.resolvers.set(typeId, resolver);
  }

  resolve(player: P, entities: readonly E[],
    onError?: (targetId: string, error: unknown) => void): CursorTarget | undefined {
    let best: CursorTarget | undefined;
    let runnerUpDistance = Number.POSITIVE_INFINITY;
    for (const entity of entities) {
      let candidate: CursorTarget | undefined;
      try {
        const resolver = this.resolvers.get(entity.typeId);
        if (!resolver) continue;
        const hit = resolver(player, entity);
        if (!hit || (hit.rank !== 0 && hit.rank !== 1) ||
          !Number.isFinite(hit.distance) || hit.distance < 0 ||
          typeof hit.execute !== "function") continue;
        // Snapshot getters so another game's hit cannot be hidden by a broken candidate.
        candidate = {
          rank: hit.rank,
          distance: hit.distance,
          key: typeof hit.key === "string" && hit.key.length > 0 ? hit.key : entity.id,
          execute: hit.execute,
        };
      } catch (error) {
        if (onError) onError(entity.id, error);
        else throw error;
        continue;
      }
      if (!best || candidate.rank < best.rank) {
        best = candidate;
        runnerUpDistance = Number.POSITIVE_INFINITY;
      } else if (candidate.rank === best.rank) {
        if (candidate.distance < best.distance) {
          runnerUpDistance = best.distance;
          best = candidate;
        } else if (candidate.distance < runnerUpDistance) {
          runnerUpDistance = candidate.distance;
        }
      }
    }
    return best && runnerUpDistance - best.distance <= SAME_TARGET_DISTANCE_EPSILON
      ? undefined : best;
  }
}

