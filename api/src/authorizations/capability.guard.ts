import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthorizationService } from './authorization.service';

export const REQUIRED_CAPABILITY_KEY = 'requiredCapability';

/**
 * Require a live capability grant for this route (#660), e.g.
 * `@RequireCapability('bond:redeem:{bondId}')`. `{name}` placeholders are
 * filled from route params, so one grant covers exactly one resource. Use
 * with `JwtAuthGuard` before `CapabilityGuard`.
 */
export const RequireCapability = (scopeTemplate: string) => SetMetadata(REQUIRED_CAPABILITY_KEY, scopeTemplate);

const PLACEHOLDER = /\{([A-Za-z0-9_]+)\}/g;

/** `bond:redeem:{bondId}` + `{ bondId: '7' }` → `bond:redeem:7`; null if a param is missing. */
export function resolveCapabilityScope(template: string, params: Record<string, unknown> = {}): string | null {
  let missing = false;
  const scope = template.replace(PLACEHOLDER, (_match, name: string) => {
    const value = params[name];
    if (typeof value !== 'string' || value.length === 0) {
      missing = true;
      return '';
    }
    return value;
  });
  return missing ? null : scope;
}

/**
 * Checks the grant on every request, at request time: a capability that
 * expired a second ago, or was revoked mid-session, stops working on the next
 * call. Nothing is cached between requests, so a retried request is judged
 * afresh against the grant's state at the moment of the retry.
 */
@Injectable()
export class CapabilityGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authorizations: AuthorizationService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const template = this.reflector.getAllAndOverride<string | undefined>(REQUIRED_CAPABILITY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!template) return true;

    const request = context.switchToHttp().getRequest();
    const subject: string | undefined = request.user?.walletAddress;
    if (!subject) throw new UnauthorizedException('Authentication required');

    const scope = resolveCapabilityScope(template, request.params);
    // A route whose template cannot be filled fails closed: granting on a
    // partially-filled scope could match a broader grant than intended.
    if (!scope) {
      throw new ForbiddenException({ message: 'Capability scope could not be resolved', code: 'CAPABILITY_REQUIRED' });
    }

    const decision = this.authorizations.checkCapability(subject, scope);
    if (decision.allowed) {
      request.capabilityGrantId = decision.grant.id;
      return true;
    }
    const code =
      decision.reason === 'expired'
        ? 'CAPABILITY_EXPIRED'
        : decision.reason === 'revoked'
          ? 'CAPABILITY_REVOKED'
          : 'CAPABILITY_REQUIRED';
    throw new ForbiddenException({
      message:
        decision.reason === 'expired'
          ? `Capability "${scope}" has expired; ask its grantor to renew it`
          : decision.reason === 'revoked'
            ? `Capability "${scope}" was revoked`
            : `Capability "${scope}" is required`,
      code,
      scope,
    });
  }
}
