import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  AllowlistViolationError,
  UrlContentAllowlistService,
  isPublicIpAddress,
  validateAllowedContent,
  validateAllowedUrl,
  validateAllowedUrlWithDns,
} from './url-content-allowlist';

describe('Strict URL and content allow-lists (#715)', () => {
  const ADMIN = { id: 'GADMIN', isAdmin: true };
  const USER = { id: 'GUSER', roles: ['investor'] };

  describe('IPv4 & IPv6 SSRF range classification', () => {
    it('accepts globally routable public IPv4 and IPv6 addresses', () => {
      expect(isPublicIpAddress('8.8.8.8')).toBe(true);
      expect(isPublicIpAddress('1.1.1.1')).toBe(true);
      expect(isPublicIpAddress('2606:4700:4700::1111')).toBe(true);
      expect(isPublicIpAddress('::ffff:8.8.8.8')).toBe(true);
    });

    it('blocks private, loopback, metadata, CGNAT, documentation, and IPv4-mapped/NAT64 internal IPs', () => {
      const blocked = [
        '0.0.0.0',
        '10.0.0.1',
        '100.64.0.1',
        '127.0.0.1',
        '169.254.169.254', // AWS/GCP cloud metadata
        '172.16.0.1',
        '172.31.255.254',
        '192.168.1.1',
        '192.0.2.1',
        '224.0.0.1',
        '255.255.255.255',
        '::',
        '::1',
        'fc00::1',
        'fd12:3456::1',
        'fe80::1',
        'ff02::1',
        '2001:db8::1',
        '::ffff:169.254.169.254',
        '::ffff:127.0.0.1',
        '::127.0.0.1',
        '::169.254.169.254',
        '2002:7f00:0001::',
        '100::1',
        '64:ff9b::10.0.0.5',
        '64:ff9b:1::1',
        '2001::1',
        '2001:2::1',
        'not-an-ip',
        '',
      ];
      for (const ip of blocked) {
        expect(isPublicIpAddress(ip)).toBe(false);
      }
    });
  });

  describe('URL allow-list normal and failure paths', () => {
    it('accepts allow-listed HTTPS domains including subdomain wildcards', () => {
      expect(validateAllowedUrl('https://soroban-testnet.stellar.org/').allowed).toBe(true);
      expect(validateAllowedUrl('https://horizon.stellar.org/ledgers').allowed).toBe(true);
      expect(validateAllowedUrl('https://bafy123.ipfs.dweb.link/report.pdf').allowed).toBe(true);
      expect(validateAllowedUrl('https://registry.verra.org/v1/project/101').allowed).toBe(true);
    });

    it('rejects disallowed schemes, embedded credentials, non-allowlisted ports, and path traversal', () => {
      expect(validateAllowedUrl('http://registry.verra.org/v1').code).toBe('DISALLOWED_SCHEME');
      expect(validateAllowedUrl('file:///etc/passwd').code).toBe('DISALLOWED_SCHEME');
      expect(validateAllowedUrl('javascript:alert(1)').code).toBe('DISALLOWED_SCHEME');
      expect(validateAllowedUrl('https://user:pass@registry.verra.org/v1').code).toBe('EMBEDDED_CREDENTIALS');
      expect(validateAllowedUrl('https://registry.verra.org:8443/v1').code).toBe('DISALLOWED_PORT');
      expect(validateAllowedUrl('https://registry.verra.org/v1/../../secret').code).toBe('PATH_TRAVERSAL');
      expect(validateAllowedUrl('https://registry.verra.org/v1/%2e%2e/secret').code).toBe('PATH_TRAVERSAL');
      expect(validateAllowedUrl('https://registry.verra.org/v1/%252e%252e/secret').code).toBe('PATH_TRAVERSAL');
      expect(validateAllowedUrl(`https://registry.verra.org/${'a'.repeat(2100)}`).code).toBe('URL_TOO_LONG');
    });

    it('rejects SSRF bypasses: localhost, decimal/octal/hex IPs, IPv6 loopback, and evil suffixes', () => {
      expect(validateAllowedUrl('https://localhost/admin').code).toBe('PRIVATE_IP_BLOCKED');
      expect(validateAllowedUrl('https://127.0.0.1/admin').code).toBe('PRIVATE_IP_BLOCKED');
      expect(validateAllowedUrl('https://2130706433/admin').code).toBe('PRIVATE_IP_BLOCKED'); // decimal 127.0.0.1
      expect(validateAllowedUrl('https://0x7f000001/admin').code).toBe('PRIVATE_IP_BLOCKED'); // hex 127.0.0.1
      expect(validateAllowedUrl('https://169.254.169.254/latest/meta-data/').code).toBe('PRIVATE_IP_BLOCKED');
      expect(validateAllowedUrl('https://[::1]/admin').code).toBe('PRIVATE_IP_BLOCKED');
      expect(validateAllowedUrl('https://[::ffff:169.254.169.254]/').code).toBe('PRIVATE_IP_BLOCKED');
      expect(validateAllowedUrl('https://[::127.0.0.1]/').code).toBe('PRIVATE_IP_BLOCKED');
      expect(validateAllowedUrl('https://[2002:7f00:1::]/').code).toBe('PRIVATE_IP_BLOCKED');
      // Subdomain confusion: evil-stellar.org must NOT match *.stellar.org
      expect(validateAllowedUrl('https://evil-stellar.org/').code).toBe('DISALLOWED_HOST');
      expect(validateAllowedUrl('https://stellar.org.attacker.com/').code).toBe('DISALLOWED_HOST');
    });
  });

  describe('DNS rebinding verification & retry path', () => {
    it('retries transient EAI_AGAIN DNS errors and pins verified public IP', async () => {
      let calls = 0;
      const resolveFn = jest.fn(async () => {
        calls += 1;
        if (calls === 1) {
          const err: any = new Error('temporary dns failure');
          err.code = 'EAI_AGAIN';
          throw err;
        }
        return ['104.18.12.34'];
      });

      const res = await validateAllowedUrlWithDns('https://registry.verra.org/v1/project/1', undefined, {
        resolveFn,
        maxAttempts: 2,
        retryBackoffMs: 1,
      });

      expect(res.allowed).toBe(true);
      expect(res.pinnedIp).toBe('104.18.12.34');
      expect(res.attempts).toBe(2);
    });

    it('rejects DNS rebinding when any resolved A/AAAA record is non-public', async () => {
      const resolveFn = jest.fn(async () => ['104.18.12.34', '169.254.169.254']);
      const res = await validateAllowedUrlWithDns('https://registry.verra.org/v1/project/1', undefined, {
        resolveFn,
        maxAttempts: 2,
      });

      expect(res.allowed).toBe(false);
      expect(res.code).toBe('PRIVATE_IP_BLOCKED');
      expect(resolveFn).toHaveBeenCalledTimes(1);
    });

    it('fails closed without retry on terminal ENOTFOUND', async () => {
      const resolveFn = jest.fn(async () => {
        const err: any = new Error('not found');
        err.code = 'ENOTFOUND';
        throw err;
      });
      const res = await validateAllowedUrlWithDns('https://registry.verra.org/v1', undefined, {
        resolveFn,
        maxAttempts: 3,
      });

      expect(res.allowed).toBe(false);
      expect(res.code).toBe('DNS_RESOLUTION_FAILED');
      expect(resolveFn).toHaveBeenCalledTimes(1);
    });
  });

  describe('Content allow-list validation', () => {
    it('accepts allow-listed MIME types with valid magic bytes and size', () => {
      expect(
        validateAllowedContent({
          contentType: 'application/json; charset=utf-8',
          contentLength: 24,
          body: '{"status":"verified"}',
        }),
      ).toEqual({ allowed: true, normalizedMime: 'application/json' });

      expect(
        validateAllowedContent({
          contentType: 'application/pdf',
          body: Buffer.from('%PDF-1.7\nbody'),
        }),
      ).toEqual({ allowed: true, normalizedMime: 'application/pdf' });
    });

    it('rejects disallowed MIME types, oversized payloads, magic-byte mismatches, and active/executable content', () => {
      expect(validateAllowedContent({ contentType: 'text/html' }).code).toBe('DISALLOWED_CONTENT_TYPE');
      expect(validateAllowedContent({ contentType: 'application/javascript' }).code).toBe('DISALLOWED_CONTENT_TYPE');
      expect(validateAllowedContent({ contentType: 'image/svg+xml' }).code).toBe('DISALLOWED_CONTENT_TYPE');
      expect(validateAllowedContent({ contentType: 'application/json', contentLength: 10 * 1024 * 1024 }).code).toBe(
        'CONTENT_TOO_LARGE',
      );
      expect(
        validateAllowedContent({ contentType: 'application/pdf', body: Buffer.from('not-a-pdf') }).code,
      ).toBe('CONTENT_MAGIC_MISMATCH');
      expect(
        validateAllowedContent({ contentType: 'text/plain', body: '<!DOCTYPE html><script>alert(1)</script>' }).code,
      ).toBe('ACTIVE_CONTENT_BLOCKED');
      expect(
        validateAllowedContent({ contentType: 'application/octet-stream', body: Buffer.from([0x4d, 0x5a, 0x90, 0x00]) })
          .code,
      ).toBe('ACTIVE_CONTENT_BLOCKED');
    });
  });

  describe('UrlContentAllowlistService authorization and atomic rollback', () => {
    it('enforces admin-only policy updates, rejects unsafe rules, and rolls back cleanly', () => {
      const service = new UrlContentAllowlistService();

      expect(() =>
        service.updatePolicy(USER, { url: { allowedHosts: ['partner.example.com'] } }),
      ).toThrow(ForbiddenException);
      expect(() => service.rollbackPolicy(USER)).toThrow(ForbiddenException);

      // Unsafe wildcards and schemes are rejected even for admins
      expect(() => service.updatePolicy(ADMIN, { url: { allowedHosts: ['*'] } })).toThrow(AllowlistViolationError);
      expect(() => service.updatePolicy(ADMIN, { url: { allowedSchemes: ['javascript:'] } })).toThrow(
        AllowlistViolationError,
      );
      expect(() => service.updatePolicy(ADMIN, { content: { allowedMimeTypes: ['*/*'] } })).toThrow(
        AllowlistViolationError,
      );

      // Valid update adds a new partner host
      expect(service.validateUrl('https://partner.verdant.earth/doc').allowed).toBe(false);
      const updated = service.updatePolicy(ADMIN, {
        url: { allowedHosts: [...service.getPolicySnapshot().url.allowedHosts, 'partner.verdant.earth'] },
      });
      expect(updated.version).toBe(2);
      expect(service.validateUrl('https://partner.verdant.earth/doc').allowed).toBe(true);

      // Atomic rollback restores version 1 immediately
      const rolledBack = service.rollbackPolicy(ADMIN);
      expect(rolledBack.version).toBe(1);
      expect(service.validateUrl('https://partner.verdant.earth/doc').allowed).toBe(false);
      expect(() => service.rollbackPolicy(ADMIN)).toThrow(BadRequestException);
    });
  });
});
