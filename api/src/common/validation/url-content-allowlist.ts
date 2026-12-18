import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import * as dns from 'node:dns/promises';
import * as net from 'node:net';

/**
 * Strict URL and Content Allow-List Enforcement (#715).
 *
 * Implements defense-in-depth against SSRF, open redirects, MIME confusion,
 * and active-content injection:
 *  - Scheme, host (O(1) exact Set + bounded label-suffix walk), port, and path
 *    traversal validation using WHATWG URL canonicalization.
 *  - O(1) bit-level IPv4 & IPv6 private, loopback, link-local / cloud metadata,
 *    CGNAT, IPv4-mapped IPv6, and NAT64 CIDR blocking.
 *  - DNS resolution verification with transient-error retry and IP pinning to
 *    mitigate DNS rebinding (TOCTOU).
 *  - Strict MIME allow-listing, content-length bounds, executable magic-byte
 *    rejection, and WHATWG HTML/script active-content sniffing.
 *  - Admin-gated runtime policy updates with O(1) atomic snapshot rollback.
 */

export type AllowlistErrorCode =
  | 'INVALID_URL'
  | 'URL_TOO_LONG'
  | 'DISALLOWED_SCHEME'
  | 'EMBEDDED_CREDENTIALS'
  | 'DISALLOWED_PORT'
  | 'PATH_TRAVERSAL'
  | 'DISALLOWED_HOST'
  | 'PRIVATE_IP_BLOCKED'
  | 'DNS_RESOLUTION_FAILED'
  | 'DISALLOWED_CONTENT_TYPE'
  | 'CONTENT_TOO_LARGE'
  | 'CONTENT_MAGIC_MISMATCH'
  | 'ACTIVE_CONTENT_BLOCKED'
  | 'INVALID_POLICY';

export class AllowlistViolationError extends Error {
  constructor(
    public readonly code: AllowlistErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AllowlistViolationError';
  }
}

export interface UrlAllowlistPolicy {
  /** Allowed URL schemes including trailing colon, e.g. ['https:']. */
  allowedSchemes: string[];
  /** Allowed hostnames (exact, e.g. 'registry.verra.org', or suffix wildcard '*.stellar.org'). */
  allowedHosts: string[];
  /** Allowed ports (empty string represents default port for scheme). */
  allowedPorts: string[];
  /** Optional host-specific required path prefixes (keyed by lowercased hostname). */
  pathPrefixesByHost?: Record<string, string[]>;
  /** Maximum URL length in characters. Default 2048. */
  maxUrlLength: number;
  /** Whether raw public IP literals may bypass hostname matching (default false). */
  allowPublicIpLiterals: boolean;
}

export interface ContentAllowlistPolicy {
  /** Allowed normalized MIME types, e.g. 'application/json'. */
  allowedMimeTypes: string[];
  /** Maximum accepted payload size in bytes. Default 5 MiB. */
  maxContentBytes: number;
  /** Reject executable signatures and browser-sniffable HTML/script payloads. */
  blockActiveAndExecutableContent: boolean;
}

export interface StrictAllowlistPolicy {
  version: number;
  updatedAt: string;
  updatedBy: string;
  url: UrlAllowlistPolicy;
  content: ContentAllowlistPolicy;
}

export interface AllowlistActor {
  id: string;
  isAdmin?: boolean;
  roles?: readonly string[];
}

export interface UrlValidationResult {
  allowed: boolean;
  normalizedUrl?: string;
  hostname?: string;
  code?: AllowlistErrorCode;
  reason?: string;
}

export interface DnsValidatedUrlResult extends UrlValidationResult {
  resolvedIps?: string[];
  pinnedIp?: string;
  attempts?: number;
}

export interface ContentValidationInput {
  contentType?: string | null;
  contentLength?: number;
  body?: Buffer | string;
}

export interface ContentValidationResult {
  allowed: boolean;
  normalizedMime?: string;
  code?: AllowlistErrorCode;
  reason?: string;
}

export type DnsResolveFn = (hostname: string) => Promise<string[]>;

export interface DnsValidationOptions {
  resolveFn?: DnsResolveFn;
  maxAttempts?: number;
  retryBackoffMs?: number;
}

const MAX_POLICY_HISTORY = 20;
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const MIME_TYPE_REGEX = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const FORBIDDEN_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'gopher:', 'blob:']);
const RETRYABLE_DNS_CODES = new Set(['EAI_AGAIN', 'ETIMEDOUT', 'ESERVFAIL', 'ECONNREFUSED']);
const SNIFF_WINDOW_BYTES = 1445;

const HTML_ACTIVE_SNIFF =
  /^[\t\n\f\r ]*(?:<!DOCTYPE HTML|<HTML|<HEAD|<SCRIPT|<IFRAME|<H1|<DIV|<FONT|<TABLE|<A|<STYLE|<TITLE|<B|<BODY|<BR|<P|<!--)[ >]/i;
const SCRIPT_TAG_SNIFF = /<script[\s>/]|javascript:|on(?:load|error|click|mouseover)\s*=/i;

export const DEFAULT_URL_POLICY: Readonly<UrlAllowlistPolicy> = Object.freeze({
  allowedSchemes: ['https:'],
  allowedHosts: [
    'soroban-testnet.stellar.org',
    'horizon-testnet.stellar.org',
    'horizon.stellar.org',
    '*.stellar.org',
    'registry.verra.org',
    'gateway.pinata.cloud',
    'ipfs.io',
    '*.ipfs.dweb.link',
    'oracle.verdant.io',
  ],
  allowedPorts: ['', '443'],
  maxUrlLength: 2048,
  allowPublicIpLiterals: false,
});

export const DEFAULT_CONTENT_POLICY: Readonly<ContentAllowlistPolicy> = Object.freeze({
  allowedMimeTypes: [
    'application/json',
    'application/pdf',
    'text/plain',
    'image/png',
    'image/jpeg',
    'application/octet-stream',
  ],
  maxContentBytes: 5 * 1024 * 1024,
  blockActiveAndExecutableContent: true,
});

// ── O(1) Bit-Level IPv4 & IPv6 Public Range Validation ───────────────────────

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (let i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null;
    const octet = Number(parts[i]);
    if (octet < 0 || octet > 255) return null;
    acc = (acc * 256) + octet;
  }
  return acc >>> 0;
}

function isIpv4Public(ipUint32: number): boolean {
  const a = (ipUint32 >>> 24) & 0xff;
  const b = (ipUint32 >>> 16) & 0xff;
  const c = (ipUint32 >>> 8) & 0xff;

  if (a === 0) return false; // 0.0.0.0/8 unspecified
  if (a === 10) return false; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // 192.0.0.0/24 & 192.0.2.0/24
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast

  return true;
}

function parseIpv6ToGroups(rawIp: string): number[] | null {
  // Strip optional zone ID (e.g. %eth0) and brackets
  const cleaned = rawIp.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!cleaned) return null;

  // Handle embedded IPv4 suffix (e.g. ::ffff:169.254.169.254)
  let working = cleaned;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4ToUint32(working.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(Number.parseInt(token, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSegment(doubleColonParts[0]);
  const right = parseSegment(doubleColonParts[1]);
  if (!left || !right || left.length + right.length >= 8) return null;

  const zeros = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}

/**
 * Returns true iff `ip` is a valid globally routable public IPv4 or IPv6 address.
 * Fails closed (returns false) for malformed strings or private/reserved CIDRs.
 * Time: O(1), Space: O(1).
 */
export function isPublicIpAddress(ip: string): boolean {
  if (typeof ip !== 'string' || !ip.trim()) return false;
  const trimmed = ip.trim().replace(/^\[|\]$/g, '');

  if (net.isIPv4(trimmed)) {
    const v4 = parseIpv4ToUint32(trimmed);
    return v4 !== null && isIpv4Public(v4);
  }

  if (net.isIPv6(trimmed)) {
    const g = parseIpv6ToGroups(trimmed);
    if (!g) return false;

    const allZero = g.every((v) => v === 0);
    if (allZero) return false; // ::/128 unspecified

    const isLoopback = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1;
    if (isLoopback) return false; // ::1/128 loopback

    // Deprecated IPv4-compatible IPv6 ::/96 (e.g. ::127.0.0.1, ::169.254.169.254) — RFC 4291 / RFC 6890
    const isIpv4Compatible =
      g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    if (isIpv4Compatible) return false;

    // IPv4-mapped IPv6 ::ffff:0:0/96
    const isV4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
    if (isV4Mapped) {
      const embeddedV4 = ((g[6] << 16) | g[7]) >>> 0;
      return isIpv4Public(embeddedV4);
    }

    // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) and local-use 64:ff9b:1::/48 (RFC 8215)
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return false;
    const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    if (isNat64) {
      const embeddedV4 = ((g[6] << 16) | g[7]) >>> 0;
      return isIpv4Public(embeddedV4);
    }

    // Discard-Only 100::/64 (RFC 6666)
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false;
    // IETF Protocol Assignments 2001::/23 (covers Teredo 2001::/32, Benchmarking 2001:2::/48)
    if (g[0] === 0x2001 && (g[1] & 0xfe00) === 0x0000) return false;
    // Deprecated 6to4 transition prefix 2002::/16 (embeds IPv4 in g[1..2])
    if (g[0] === 0x2002) return false;
    if ((g[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 Unique Local
    if ((g[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 Link-local
    if ((g[0] & 0xff00) === 0xff00) return false; // ff00::/8 Multicast
    if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // 2001:db8::/32 Documentation

    return true;
  }

  return false;
}

// ── Host Allow-List Matching (O(1) exact + O(labels) suffix walk) ───────────

interface CompiledHostMatcher {
  exact: Set<string>;
  wildcardSuffixes: Set<string>;
}

function compileHostMatcher(allowedHosts: readonly string[]): CompiledHostMatcher {
  const exact = new Set<string>();
  const wildcardSuffixes = new Set<string>();
  for (const raw of allowedHosts) {
    const normalized = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!normalized) continue;
    if (normalized.startsWith('*.')) {
      const suffix = normalized.slice(2);
      if (suffix && suffix.includes('.')) {
        wildcardSuffixes.add(suffix);
      }
    } else {
      exact.add(normalized);
    }
  }
  return { exact, wildcardSuffixes };
}

function hostMatchesAllowlist(hostname: string, matcher: CompiledHostMatcher): boolean {
  if (matcher.exact.has(hostname)) return true;
  // Walk subdomain boundaries: e.g. 'a.b.stellar.org' -> check 'b.stellar.org', then 'stellar.org'
  let dotIdx = hostname.indexOf('.');
  while (dotIdx !== -1) {
    const suffix = hostname.slice(dotIdx + 1);
    if (matcher.wildcardSuffixes.has(suffix)) return true;
    dotIdx = hostname.indexOf('.', dotIdx + 1);
  }
  return false;
}

// ── Pure URL & Content Validators ────────────────────────────────────────────

/**
 * Strictly validates a URL against scheme, host, port, path traversal, and
 * private-IP literal rules.
 *
 * Complexity:
 *  - Time:  O(L) where L = rawUrl.length (O(1) exact host check, O(labels) wildcard check)
 *  - Space: O(L) for parsed URL normalization
 */
export function validateAllowedUrl(
  rawUrl: string,
  policy: UrlAllowlistPolicy = DEFAULT_URL_POLICY,
): UrlValidationResult {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { allowed: false, code: 'INVALID_URL', reason: 'URL must be a non-empty string' };
  }
  if (rawUrl.length > policy.maxUrlLength) {
    return {
      allowed: false,
      code: 'URL_TOO_LONG',
      reason: `URL exceeds maximum allowed length of ${policy.maxUrlLength} characters`,
    };
  }
  if (CONTROL_CHAR_REGEX.test(rawUrl)) {
    return { allowed: false, code: 'INVALID_URL', reason: 'URL contains forbidden control characters' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, code: 'INVALID_URL', reason: 'URL could not be parsed by WHATWG URL parser' };
  }

  const scheme = parsed.protocol.toLowerCase();
  if (FORBIDDEN_SCHEMES.has(scheme) || !policy.allowedSchemes.map((s) => s.toLowerCase()).includes(scheme)) {
    return { allowed: false, code: 'DISALLOWED_SCHEME', reason: `URL scheme "${scheme}" is not allow-listed` };
  }

  if (parsed.username || parsed.password) {
    return { allowed: false, code: 'EMBEDDED_CREDENTIALS', reason: 'Embedded URL credentials are prohibited' };
  }

  if (!policy.allowedPorts.includes(parsed.port)) {
    return {
      allowed: false,
      code: 'DISALLOWED_PORT',
      reason: `URL port "${parsed.port || 'default'}" is not allow-listed`,
    };
  }

  // Reject path traversal in raw URL (before WHATWG dot-segment collapse) and decoded pathname
  const rawAfterAuthority = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '');
  const rawPathPortion = rawAfterAuthority.split(/[?#]/)[0] ?? '';
  let decodedRawPath = rawPathPortion;
  try {
    decodedRawPath = decodeURIComponent(rawPathPortion);
    // Catch double-encoded traversal like %252e%252e
    if (/%[0-9a-fA-F]{2}/.test(decodedRawPath)) {
      decodedRawPath = decodeURIComponent(decodedRawPath);
    }
  } catch {
    return { allowed: false, code: 'INVALID_URL', reason: 'URL pathname contains invalid percent-encoding' };
  }
  const rawPath = parsed.pathname;
  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return { allowed: false, code: 'INVALID_URL', reason: 'URL pathname contains invalid percent-encoding' };
  }
  if (
    /(?:^|\/)\.\.(?:\/|$)/.test(rawPathPortion) ||
    /(?:^|\/)\.\.(?:\/|$)/.test(decodedRawPath) ||
    /(?:^|\/)\.\.(?:\/|$)/.test(rawPath) ||
    /(?:^|\/)\.\.(?:\/|$)/.test(decodedPath) ||
    decodedRawPath.includes('\\') ||
    decodedPath.includes('\\') ||
    CONTROL_CHAR_REGEX.test(decodedRawPath) ||
    CONTROL_CHAR_REGEX.test(decodedPath)
  ) {
    return { allowed: false, code: 'PATH_TRAVERSAL', reason: 'URL path traversal or backslash sequence is prohibited' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const strippedHost = hostname.replace(/^\[|\]$/g, '');

  // Block localhost and all IP literals pointing to non-public space
  if (strippedHost === 'localhost' || strippedHost.endsWith('.localhost') || strippedHost.endsWith('.local')) {
    return { allowed: false, code: 'PRIVATE_IP_BLOCKED', reason: `Localhost/internal host "${hostname}" is blocked` };
  }

  if (net.isIP(strippedHost) !== 0) {
    if (!isPublicIpAddress(strippedHost)) {
      return {
        allowed: false,
        code: 'PRIVATE_IP_BLOCKED',
        reason: `IP literal "${strippedHost}" resolves to a private or reserved network range`,
      };
    }
    if (!policy.allowPublicIpLiterals) {
      return {
        allowed: false,
        code: 'DISALLOWED_HOST',
        reason: 'Raw IP literals are not permitted; use an allow-listed domain name',
      };
    }
  } else {
    const matcher = compileHostMatcher(policy.allowedHosts);
    if (!hostMatchesAllowlist(hostname, matcher)) {
      return { allowed: false, code: 'DISALLOWED_HOST', reason: `Hostname "${hostname}" is not on the URL allow-list` };
    }
  }

  const prefixes = policy.pathPrefixesByHost?.[hostname];
  if (prefixes && prefixes.length > 0 && !prefixes.some((p) => parsed.pathname.startsWith(p))) {
    return {
      allowed: false,
      code: 'DISALLOWED_HOST',
      reason: `Path "${parsed.pathname}" is not permitted for host "${hostname}"`,
    };
  }

  return {
    allowed: true,
    normalizedUrl: parsed.toString(),
    hostname,
  };
}

/**
 * Validates URL syntax/allow-list AND resolves DNS A/AAAA records to verify
 * every target IP is globally routable (blocking DNS rebinding & internal IPs).
 * Retries transient DNS errors (`EAI_AGAIN`, `ETIMEDOUT`) with exponential backoff.
 */
export async function validateAllowedUrlWithDns(
  rawUrl: string,
  policy: UrlAllowlistPolicy = DEFAULT_URL_POLICY,
  options: DnsValidationOptions = {},
): Promise<DnsValidatedUrlResult> {
  const staticCheck = validateAllowedUrl(rawUrl, policy);
  if (!staticCheck.allowed || !staticCheck.hostname) {
    return staticCheck;
  }

  const strippedHost = staticCheck.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(strippedHost) !== 0) {
    return { ...staticCheck, resolvedIps: [strippedHost], pinnedIp: strippedHost, attempts: 0 };
  }

  const resolveFn: DnsResolveFn =
    options.resolveFn ??
    (async (host: string) => {
      const records = await dns.lookup(host, { all: true });
      return records.map((r) => r.address);
    });

  const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
  const retryBackoffMs = Math.max(0, options.retryBackoffMs ?? 20);

  let lastError = 'DNS resolution failed';
  let attempts = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    try {
      const ips = await resolveFn(strippedHost);
      if (!Array.isArray(ips) || ips.length === 0) {
        return {
          allowed: false,
          code: 'DNS_RESOLUTION_FAILED',
          reason: `DNS returned no addresses for "${strippedHost}"`,
          attempts,
        };
      }

      for (const ip of ips) {
        if (!isPublicIpAddress(ip)) {
          return {
            allowed: false,
            code: 'PRIVATE_IP_BLOCKED',
            reason: `Hostname "${strippedHost}" resolved to non-public IP "${ip}"`,
            resolvedIps: ips,
            attempts,
          };
        }
      }

      return {
        ...staticCheck,
        resolvedIps: ips,
        pinnedIp: ips[0],
        attempts,
      };
    } catch (err: any) {
      const code = typeof err?.code === 'string' ? err.code : '';
      lastError = err instanceof Error ? err.message : String(err);
      if (!RETRYABLE_DNS_CODES.has(code) || attempt >= maxAttempts) {
        break;
      }
      if (retryBackoffMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryBackoffMs * Math.pow(2, attempt - 1)));
      }
    }
  }

  return {
    allowed: false,
    code: 'DNS_RESOLUTION_FAILED',
    reason: `DNS resolution failed for "${strippedHost}" after ${attempts} attempt(s): ${lastError}`,
    attempts,
  };
}

function normalizeMimeType(rawHeader?: string | null): string | null {
  if (!rawHeader || typeof rawHeader !== 'string') return null;
  const mediaType = rawHeader.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mediaType || !MIME_TYPE_REGEX.test(mediaType)) return null;
  return mediaType;
}

function detectExecutableOrBinaryMismatch(buf: Buffer, declaredMime: string): AllowlistErrorCode | null {
  // Block PE (MZ) and ELF (\x7fELF) executables unconditionally
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return 'ACTIVE_CONTENT_BLOCKED';
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return 'ACTIVE_CONTENT_BLOCKED';
  }

  // Verify magic bytes for declared binary types
  if (declaredMime === 'application/pdf') {
    if (buf.length < 5 || buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      return 'CONTENT_MAGIC_MISMATCH';
    }
  } else if (declaredMime === 'image/png') {
    if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
      return 'CONTENT_MAGIC_MISMATCH';
    }
  } else if (declaredMime === 'image/jpeg') {
    if (buf.length < 3 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
      return 'CONTENT_MAGIC_MISMATCH';
    }
  }

  return null;
}

/**
 * Strictly validates response or upload Content-Type, byte size, magic bytes,
 * and active-content signatures against the content allow-list.
 *
 * Complexity:
 *  - Time:  O(min(B, 1445)) for sniffing window + O(1) MIME lookup
 *  - Space: O(1) auxiliary
 */
export function validateAllowedContent(
  input: ContentValidationInput,
  policy: ContentAllowlistPolicy = DEFAULT_CONTENT_POLICY,
): ContentValidationResult {
  const normalizedMime = normalizeMimeType(input.contentType);
  if (!normalizedMime) {
    return {
      allowed: false,
      code: 'DISALLOWED_CONTENT_TYPE',
      reason: `Missing or malformed Content-Type header "${String(input.contentType ?? '')}"`,
    };
  }

  const allowedSet = new Set(policy.allowedMimeTypes.map((m) => m.toLowerCase()));
  if (!allowedSet.has(normalizedMime)) {
    return {
      allowed: false,
      normalizedMime,
      code: 'DISALLOWED_CONTENT_TYPE',
      reason: `Content-Type "${normalizedMime}" is not on the content allow-list`,
    };
  }

  if (
    typeof input.contentLength === 'number' &&
    (!Number.isFinite(input.contentLength) || input.contentLength < 0 || input.contentLength > policy.maxContentBytes)
  ) {
    return {
      allowed: false,
      normalizedMime,
      code: 'CONTENT_TOO_LARGE',
      reason: `Declared Content-Length (${input.contentLength}) exceeds max ${policy.maxContentBytes} bytes`,
    };
  }

  if (input.body !== undefined) {
    const buf = typeof input.body === 'string' ? Buffer.from(input.body, 'utf8') : input.body;
    if (buf.length > policy.maxContentBytes) {
      return {
        allowed: false,
        normalizedMime,
        code: 'CONTENT_TOO_LARGE',
        reason: `Payload size (${buf.length} bytes) exceeds max ${policy.maxContentBytes} bytes`,
      };
    }

    if (policy.blockActiveAndExecutableContent) {
      const binaryIssue = detectExecutableOrBinaryMismatch(buf, normalizedMime);
      if (binaryIssue) {
        return {
          allowed: false,
          normalizedMime,
          code: binaryIssue,
          reason:
            binaryIssue === 'CONTENT_MAGIC_MISMATCH'
              ? `Payload bytes do not match declared Content-Type "${normalizedMime}"`
              : 'Executable binary signature detected and blocked',
        };
      }

      if (normalizedMime === 'text/plain' || normalizedMime === 'application/json') {
        const head = buf.subarray(0, SNIFF_WINDOW_BYTES).toString('latin1');
        if (HTML_ACTIVE_SNIFF.test(head) || SCRIPT_TAG_SNIFF.test(head)) {
          return {
            allowed: false,
            normalizedMime,
            code: 'ACTIVE_CONTENT_BLOCKED',
            reason: `Active HTML/script signature detected inside "${normalizedMime}" payload`,
          };
        }
      }
    }
  }

  return { allowed: true, normalizedMime };
}

// ── Stateful NestJS Service with Admin Authorization & Atomic Rollback ───────

@Injectable()
export class UrlContentAllowlistService {
  private policy: StrictAllowlistPolicy;
  private readonly history: StrictAllowlistPolicy[] = [];

  constructor() {
    this.policy = {
      version: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: 'system',
      url: {
        ...DEFAULT_URL_POLICY,
        allowedSchemes: [...DEFAULT_URL_POLICY.allowedSchemes],
        allowedHosts: [...DEFAULT_URL_POLICY.allowedHosts],
        allowedPorts: [...DEFAULT_URL_POLICY.allowedPorts],
      },
      content: {
        ...DEFAULT_CONTENT_POLICY,
        allowedMimeTypes: [...DEFAULT_CONTENT_POLICY.allowedMimeTypes],
      },
    };
  }

  getPolicySnapshot(): StrictAllowlistPolicy {
    return {
      ...this.policy,
      url: {
        ...this.policy.url,
        allowedSchemes: [...this.policy.url.allowedSchemes],
        allowedHosts: [...this.policy.url.allowedHosts],
        allowedPorts: [...this.policy.url.allowedPorts],
        ...(this.policy.url.pathPrefixesByHost
          ? { pathPrefixesByHost: { ...this.policy.url.pathPrefixesByHost } }
          : {}),
      },
      content: {
        ...this.policy.content,
        allowedMimeTypes: [...this.policy.content.allowedMimeTypes],
      },
    };
  }

  validateUrl(rawUrl: string): UrlValidationResult {
    return validateAllowedUrl(rawUrl, this.policy.url);
  }

  assertUrlAllowed(rawUrl: string): string {
    const res = this.validateUrl(rawUrl);
    if (!res.allowed || !res.normalizedUrl) {
      throw new AllowlistViolationError(res.code ?? 'INVALID_URL', res.reason ?? 'URL blocked by allow-list');
    }
    return res.normalizedUrl;
  }

  validateUrlWithDns(rawUrl: string, options?: DnsValidationOptions): Promise<DnsValidatedUrlResult> {
    return validateAllowedUrlWithDns(rawUrl, this.policy.url, options);
  }

  validateContent(input: ContentValidationInput): ContentValidationResult {
    return validateAllowedContent(input, this.policy.content);
  }

  assertContentAllowed(input: ContentValidationInput): string {
    const res = this.validateContent(input);
    if (!res.allowed || !res.normalizedMime) {
      throw new AllowlistViolationError(
        res.code ?? 'DISALLOWED_CONTENT_TYPE',
        res.reason ?? 'Content blocked by allow-list',
      );
    }
    return res.normalizedMime;
  }

  /**
   * Admin-only atomic allow-list update with validation & rollback snapshot (#715).
   * Rejects dangerous schemes (`javascript:`, `file:`, `data:`) and bare wildcards (`*`).
   */
  updatePolicy(
    actor: AllowlistActor | undefined,
    patch: { url?: Partial<UrlAllowlistPolicy>; content?: Partial<ContentAllowlistPolicy> },
  ): StrictAllowlistPolicy {
    this.assertAdmin(actor);

    const nextUrl: UrlAllowlistPolicy = {
      ...this.policy.url,
      ...(patch.url ?? {}),
      allowedSchemes: patch.url?.allowedSchemes
        ? [...patch.url.allowedSchemes]
        : [...this.policy.url.allowedSchemes],
      allowedHosts: patch.url?.allowedHosts ? [...patch.url.allowedHosts] : [...this.policy.url.allowedHosts],
      allowedPorts: patch.url?.allowedPorts ? [...patch.url.allowedPorts] : [...this.policy.url.allowedPorts],
    };

    const nextContent: ContentAllowlistPolicy = {
      ...this.policy.content,
      ...(patch.content ?? {}),
      allowedMimeTypes: patch.content?.allowedMimeTypes
        ? [...patch.content.allowedMimeTypes]
        : [...this.policy.content.allowedMimeTypes],
    };

    this.validatePolicyConfig(nextUrl, nextContent);

    this.history.push(this.getPolicySnapshot());
    if (this.history.length > MAX_POLICY_HISTORY) {
      this.history.shift();
    }

    this.policy = {
      version: this.policy.version + 1,
      updatedAt: new Date().toISOString(),
      updatedBy: actor!.id,
      url: nextUrl,
      content: nextContent,
    };

    return this.getPolicySnapshot();
  }

  /**
   * Admin-only O(1) rollback to the immediately preceding allow-list snapshot (#715).
   */
  rollbackPolicy(actor: AllowlistActor | undefined): StrictAllowlistPolicy {
    this.assertAdmin(actor);
    const previous = this.history.pop();
    if (!previous) {
      throw new BadRequestException('No previous allow-list policy snapshot available for rollback');
    }
    this.policy = previous;
    return this.getPolicySnapshot();
  }

  private assertAdmin(actor: AllowlistActor | undefined): void {
    const hasAdminRole = actor?.roles?.includes('admin') ?? false;
    if (!actor || (!actor.isAdmin && !hasAdminRole)) {
      throw new ForbiddenException('Modifying or rolling back URL/content allow-lists requires admin authorization');
    }
  }

  private validatePolicyConfig(url: UrlAllowlistPolicy, content: ContentAllowlistPolicy): void {
    if (url.allowedSchemes.length === 0) {
      throw new AllowlistViolationError('INVALID_POLICY', 'At least one URL scheme must be allow-listed');
    }
    for (const scheme of url.allowedSchemes) {
      const lower = scheme.toLowerCase();
      if (FORBIDDEN_SCHEMES.has(lower) || !lower.endsWith(':')) {
        throw new AllowlistViolationError('INVALID_POLICY', `Unsafe or invalid scheme "${scheme}" cannot be allow-listed`);
      }
    }
    for (const host of url.allowedHosts) {
      const trimmed = host.trim();
      if (!trimmed || trimmed === '*' || trimmed === '*.*') {
        throw new AllowlistViolationError('INVALID_POLICY', `Overly broad wildcard host "${host}" is prohibited`);
      }
    }
    if (!Number.isInteger(url.maxUrlLength) || url.maxUrlLength < 16) {
      throw new AllowlistViolationError('INVALID_POLICY', 'maxUrlLength must be an integer >= 16');
    }
    if (content.allowedMimeTypes.length === 0) {
      throw new AllowlistViolationError('INVALID_POLICY', 'At least one content MIME type must be allow-listed');
    }
    for (const mime of content.allowedMimeTypes) {
      if (!MIME_TYPE_REGEX.test(mime.toLowerCase()) || mime.includes('*')) {
        throw new AllowlistViolationError('INVALID_POLICY', `Wildcard or invalid MIME type "${mime}" is prohibited`);
      }
    }
    if (!Number.isInteger(content.maxContentBytes) || content.maxContentBytes < 1) {
      throw new AllowlistViolationError('INVALID_POLICY', 'maxContentBytes must be a positive integer');
    }
  }
}
