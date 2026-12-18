import { ConflictException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { DEFAULT_ROLES, PermissionDiffService } from './permission-diff.service';

describe('PermissionDiffService', () => {
  let service: PermissionDiffService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PermissionDiffService],
    }).compile();

    service = module.get<PermissionDiffService>(PermissionDiffService);
  });

  describe('computeRoleDiff', () => {
    it('should detect added permissions', () => {
      const before = { ISSUER: ['bond:create'] };
      const after = { ISSUER: ['bond:create', 'bond:distribute-coupon'] };

      const diffs = service.computeRoleDiff(before, after);

      expect(diffs).toHaveLength(1);
      expect(diffs[0].added).toContain('bond:distribute-coupon');
      expect(diffs[0].removed).toHaveLength(0);
    });

    it('should detect removed permissions', () => {
      const before = { ISSUER: ['bond:create', 'bond:mature'] };
      const after = { ISSUER: ['bond:create'] };

      const diffs = service.computeRoleDiff(before, after);

      expect(diffs).toHaveLength(1);
      expect(diffs[0].removed).toContain('bond:mature');
      expect(diffs[0].added).toHaveLength(0);
    });

    it('should handle new roles', () => {
      const before = { ISSUER: ['bond:create'] };
      const after = { ISSUER: ['bond:create'], CUSTOM: ['custom:perm'] };

      const diffs = service.computeRoleDiff(before, after);

      expect(diffs).toHaveLength(1);
      expect(diffs[0].role).toBe('CUSTOM');
    });

    it('should handle no changes', () => {
      const before = { ISSUER: ['bond:create'] };
      const after = { ISSUER: ['bond:create'] };

      const diffs = service.computeRoleDiff(before, after);

      expect(diffs).toHaveLength(0);
    });
  });

  describe('generateReport', () => {
    it('should generate correct summary', () => {
      const before = {
        ISSUER: ['bond:create'],
        INVESTOR: ['bond:subscribe'],
      };
      const after = {
        ISSUER: ['bond:create', 'bond:mature'],
        INVESTOR: ['bond:subscribe'],
      };

      const report = service.generateReport(before, after);

      expect(report.summary.rolesModified).toBe(1);
      expect(report.summary.permissionsAdded).toBe(1);
      expect(report.summary.permissionsRemoved).toBe(0);
      expect(report.timestamp).toBeDefined();
    });
  });

  describe('validateRoleChanges', () => {
    it('should validate known roles', () => {
      const roles = {
        MAINTAINER: ['*:*'],
        ISSUER: ['bond:create'],
      };

      const result = service.validateRoleChanges({}, roles);

      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should reject unknown roles', () => {
      const roles = { UNKNOWN_ROLE: ['perm:1'] };

      const result = service.validateRoleChanges({}, roles);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Unknown role: UNKNOWN_ROLE');
    });

    it('should reject roles with no permissions', () => {
      const roles = { ISSUER: [] };

      const result = service.validateRoleChanges({}, roles);

      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain('no permissions');
    });
  });

  it('previews valid changes without applying them', () => {
    const before = { ISSUER: ['bond:create'] };
    const after = { ISSUER: ['bond:create', 'bond:mature'] };

    const preview = service.previewRoleChanges(before, after);

    expect(preview.valid).toBe(true);
    expect(preview.report.summary.permissionsAdded).toBe(1);
    expect(service.generateReport(before, before).summary.permissionsAdded).toBe(0);
  });

  describe('previewBeforePolicyChange (#726)', () => {
    it('normal path: previews diff against DEFAULT_ROLES, emits deterministic diffHash, and stays read-only', () => {
      const defaultSnapshot = JSON.stringify(DEFAULT_ROLES);
      const proposed = {
        ...DEFAULT_ROLES,
        ISSUER: [...DEFAULT_ROLES.ISSUER, 'bond:pause'],
      };

      const preview = service.previewBeforePolicyChange({
        actorRole: 'MAINTAINER',
        actorAddress: 'GADMIN0000000000000000000000000000000000000000000000000',
        after: proposed,
      });

      expect(preview.isReadOnlyConfirmed).toBe(true);
      expect(preview.valid).toBe(true);
      expect(preview.replayed).toBe(false);
      expect(preview.diffHash).toMatch(/^[0-9a-f]{64}$/);
      expect(preview.requiresStepUpIntent).toBe(true);
      expect(preview.report.summary).toEqual({
        rolesModified: 1,
        permissionsAdded: 1,
        permissionsRemoved: 0,
      });
      expect(JSON.stringify(DEFAULT_ROLES)).toBe(defaultSnapshot);
    });

    it('detects critical privilege escalation and maintainer lockout risks', () => {
      const escalation = service.previewBeforePolicyChange({
        actorRole: 'ADMIN',
        before: { MAINTAINER: ['*:*'], INVESTOR: ['bond:subscribe'] },
        after: { MAINTAINER: ['bond:create'], INVESTOR: ['bond:subscribe', '*:*'] },
      });

      expect(escalation.riskLevel).toBe('CRITICAL');
      expect(escalation.warnings.map((w) => w.code)).toEqual(
        expect.arrayContaining(['WILDCARD_ESCALATION', 'MAINTAINER_LOCKOUT']),
      );
    });

    it('authorization path: rejects unauthorized caller roles with ForbiddenException', () => {
      for (const role of ['INVESTOR', 'ISSUER', 'SETTLEMENT_MANAGER', '']) {
        expect(() =>
          service.previewBeforePolicyChange({
            actorRole: role,
            after: { INVESTOR: ['bond:subscribe'] },
          }),
        ).toThrow(ForbiddenException);
      }
    });

    it('failure path: rejects malformed inputs and flags invalid role entries', () => {
      expect(() =>
        service.previewBeforePolicyChange({
          actorRole: 'MAINTAINER',
          after: null as any,
        }),
      ).toThrow(BadRequestException);

      expect(() =>
        service.previewBeforePolicyChange({
          actorRole: 'MAINTAINER',
          previewId: '   ',
          after: { INVESTOR: ['bond:subscribe'] },
        }),
      ).toThrow(BadRequestException);

      const invalidRolePreview = service.previewBeforePolicyChange({
        actorRole: 'MAINTAINER',
        before: { INVESTOR: ['bond:subscribe'] },
        after: { INVESTOR: ['  '] },
      });
      expect(invalidRolePreview.valid).toBe(false);
      expect(invalidRolePreview.errors.length).toBeGreaterThan(0);
    });

    it('retry path: replays identical previewId idempotently and rejects conflicting reuse', () => {
      const req = {
        previewId: 'preview-726-1',
        actorRole: 'MAINTAINER',
        before: { ISSUER: ['bond:create'] },
        after: { ISSUER: ['bond:create', 'bond:export'] },
      };

      const first = service.previewBeforePolicyChange(req);
      const retry = service.previewBeforePolicyChange(req);

      expect(first.replayed).toBe(false);
      expect(retry.replayed).toBe(true);
      expect(retry.diffHash).toBe(first.diffHash);
      expect(retry.report).toEqual(first.report);

      expect(() =>
        service.previewBeforePolicyChange({
          ...req,
          after: { ISSUER: ['bond:create', 'bond:mature'] },
        }),
      ).toThrow(ConflictException);
    });

    it('TOCTOU verification: confirms matching diffHash and detects drift before apply', () => {
      const before = { ISSUER: ['bond:create'] };
      const after = { ISSUER: ['bond:create', 'bond:export'] };
      const preview = service.previewBeforePolicyChange({
        actorRole: 'MAINTAINER',
        before,
        after,
      });

      expect(service.verifyPreviewMatchesApply(preview.diffHash, before, after).matches).toBe(true);
      expect(
        service.verifyPreviewMatchesApply(preview.diffHash, { ISSUER: ['bond:mature'] }, after)
          .matches,
      ).toBe(false);
    });
  });
});
