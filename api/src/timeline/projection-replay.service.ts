import { ForbiddenException, Injectable } from '@nestjs/common';

export interface VersionedDomainEvent {
  id: string;
  sequence: number;
  version: number;
  type: string;
  payload: Record<string, unknown>;
}

export interface ProjectionState<TState = Record<string, unknown>> {
  projectionVersion: number;
  lastSequence: number;
  state: TState;
}

export type EventUpcaster = (event: VersionedDomainEvent) => VersionedDomainEvent;
export type ProjectionReducer<TState> = (state: TState, event: VersionedDomainEvent) => TState;

export interface ReplayActor {
  userId: string;
  roles?: string[];
}

/**
 * Versioned event replay engine for projections with snapshot rollback (#714).
 */
@Injectable()
export class ProjectionReplayService<TState = Record<string, unknown>> {
  private readonly upcasters = new Map<string, EventUpcaster>();

  registerUpcaster(type: string, fromVersion: number, upcaster: EventUpcaster): void {
    this.upcasters.set(`${type}@v${fromVersion}`, upcaster);
  }

  replay(
    events: VersionedDomainEvent[],
    initialState: TState,
    reducer: ProjectionReducer<TState>,
    targetVersion: number,
    actor: ReplayActor,
    previousSnapshot?: ProjectionState<TState>,
  ): ProjectionState<TState> {
    if (!actor.roles?.includes('admin')) {
      throw new ForbiddenException('Admin role required to replay projections');
    }

    const ordered = [...events].sort((a, b) => a.sequence - b.sequence);
    const resumeFrom = previousSnapshot?.lastSequence ?? 0;
    let currentState = previousSnapshot ? structuredClone(previousSnapshot.state) : structuredClone(initialState);
    let lastSequence = resumeFrom;

    try {
      for (const rawEvent of ordered) {
        if (rawEvent.sequence <= resumeFrom) continue;

        let event = { ...rawEvent, payload: { ...rawEvent.payload } };
        while (event.version < targetVersion) {
          const upcaster = this.upcasters.get(`${event.type}@v${event.version}`);
          if (!upcaster) {
            throw new Error(
              `Missing upcaster for ${event.type} from v${event.version} to v${targetVersion}`,
            );
          }
          event = upcaster(event);
        }

        currentState = reducer(currentState, event);
        lastSequence = event.sequence;
      }

      return {
        projectionVersion: targetVersion,
        lastSequence,
        state: currentState,
      };
    } catch (err) {
      if (previousSnapshot) {
        return structuredClone(previousSnapshot);
      }
      throw err;
    }
  }
}
