import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  appendCertificationVersion,
  CertificationVersion,
  rollbackCertificationVersion,
} from './certification-versions';

const NOW = 1_800_000_000_000;

describe('project certification versioning and rollback (#763)', () => {
  let history: CertificationVersion[];

  beforeEach(() => {
    history = appendCertificationVersion([], ['bafy-a'], NOW);
    history = appendCertificationVersion(history, ['bafy-b'], NOW + 1);
  });

  it('appends versions with merged, de-duplicated CIDs', () => {
    expect(history.map((v) => v.version)).toEqual([1, 2]);
    expect(history[1].cids).toEqual(['bafy-a', 'bafy-b']);
    const again = appendCertificationVersion(history, ['bafy-b', ' '], NOW + 2);
    expect(again[2].cids).toEqual(['bafy-a', 'bafy-b']);
  });

  it('refuses an append when expectedVersion is stale', () => {
    expect(() => appendCertificationVersion(history, ['bafy-c'], NOW, { expectedVersion: 1 })).toThrow(
      ConflictException,
    );
  });

  it('rejects an empty CID set', () => {
    expect(() => appendCertificationVersion([], ['  '], NOW)).toThrow(BadRequestException);
  });

  it('rollback appends a new version copying the target CIDs and never truncates history', () => {
    const rolled = rollbackCertificationVersion(history, 1, NOW + 5);
    expect(rolled).toHaveLength(3);
    expect(rolled[0]).toEqual(history[0]);
    expect(rolled[2].version).toBe(3);
    expect(rolled[2].cids).toEqual(['bafy-a']);
    expect(rolled[2].rolledBackFrom).toBe(2);
  });

  it('rollback to a missing version is refused', () => {
    expect(() => rollbackCertificationVersion(history, 9, NOW)).toThrow(BadRequestException);
  });

  it('rollback to the current version is a no-op error', () => {
    expect(() => rollbackCertificationVersion(history, 2, NOW)).toThrow(BadRequestException);
  });

  it('rollback honours expectedVersion', () => {
    expect(() => rollbackCertificationVersion(history, 1, NOW, { expectedVersion: 1 })).toThrow(ConflictException);
  });
});
