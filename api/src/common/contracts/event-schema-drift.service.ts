import { ForbiddenException, Injectable } from '@nestjs/common';
import { Permission, Role } from '../../auth/rbac';
import { EVENT_SCHEMA_BASELINE } from './event-schema-baseline';
import {
  detectSchemaDrift,
  EventSchemaDriftMonitor,
  ObservationResult,
  ObservedEvent,
  RuntimeDriftSummary,
  SchemaDriftReport,
} from './event-schema-drift';

export interface DriftActor {
  walletAddress?: string;
  roles?: string[];
  permissions?: string[];
  isAdmin?: boolean;
}

export interface EventSchemaDriftOverview {
  evaluatedAt: string;
  static: SchemaDriftReport;
  runtime: RuntimeDriftSummary;
}

/** Same audience as the release gate: maintainers and incident managers. */
export function canViewSchemaDrift(actor?: DriftActor): boolean {
  if (!actor) return false;
  if (actor.isAdmin === true) return true;
  return (
    (actor.permissions ?? []).includes(Permission.MANAGE_INCIDENTS) ||
    (actor.roles ?? []).includes(Role.MAINTAINER)
  );
}

/**
 * Nest wrapper around the pure drift detector (#541). Consumers call
 * `observe` on every inbound cross-service event; operators and the release
 * gate read `staticReport` / `overview`.
 */
@Injectable()
export class EventSchemaDriftService {
  private readonly monitor = new EventSchemaDriftMonitor();

  /** Static diff of the live contract map against the committed baseline. */
  staticReport(): SchemaDriftReport {
    return detectSchemaDrift(EVENT_SCHEMA_BASELINE);
  }

  /**
   * Record one inbound event. Never throws: drift must be observable without
   * becoming a new failure mode for the consumer. Callers decide whether a
   * non-conforming event is dead-lettered (per the contract's
   * allowedFailureBehavior); this only reports.
   */
  observe(event: ObservedEvent, now?: Date): ObservationResult {
    return this.monitor.observe(event, now);
  }

  /** Internal read for the release gate, which enforces its own authorization. */
  runtimeSummary(): RuntimeDriftSummary {
    return this.monitor.summary();
  }

  overview(actor: DriftActor | undefined, now: Date = new Date()): EventSchemaDriftOverview {
    if (!canViewSchemaDrift(actor)) {
      throw new ForbiddenException('Maintainer or manage_incidents permission required to view schema drift');
    }
    return { evaluatedAt: now.toISOString(), static: this.staticReport(), runtime: this.monitor.summary() };
  }
}
