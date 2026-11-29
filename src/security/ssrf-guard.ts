import { isIP } from 'node:net';

export interface SsrfValidationResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly normalizedUrl?: string;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  '169.254.169.254'
]);

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local & cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::1' || normalized === '::' || normalized === '0:0:0:0:0:0:0:1') return true;
  if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice(7);
    if (isIP(mapped) === 4) return isPrivateOrReservedIpv4(mapped);
  }
  return false;
}

/**
 * Validates outbound HTTP(S)/WS(S) URLs against Server-Side Request Forgery (SSRF):
 * rejects userinfo credentials, non-allowlisted protocols, cloud metadata endpoints,
 * loopback/RFC1918/link-local IPs, and cleartext transports in non-local environments.
 */
export function validateSafeExternalUrl(
  rawUrl: string,
  options: {
    readonly allowedProtocols?: readonly string[];
    readonly allowLocalhost?: boolean;
    readonly requireTls?: boolean;
  } = {}
): SsrfValidationResult {
  const allowedProtocols = options.allowedProtocols ?? ['https:', 'http:'];
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'Malformed URL.' };
  }

  if (!allowedProtocols.includes(parsed.protocol)) {
    return { ok: false, reason: `Disallowed URL protocol "${parsed.protocol}".` };
  }

  if (options.requireTls && parsed.protocol !== 'https:' && parsed.protocol !== 'wss:') {
    return { ok: false, reason: `TLS transport (https/wss) required, received "${parsed.protocol}".` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Embedded URL credentials are prohibited.' };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) {
    return { ok: false, reason: 'Missing hostname.' };
  }

  // Always block cloud metadata hostnames even in local dev
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'instance-data'
  ) {
    return { ok: false, reason: `SSRF blocked: cloud metadata host "${host}" is forbidden.` };
  }

  if (!options.allowLocalhost) {
    if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.local') || host.endsWith('.internal')) {
      return { ok: false, reason: `SSRF blocked: internal/loopback hostname "${host}" is forbidden.` };
    }

    const ipKind = isIP(host);
    if (ipKind === 4 && isPrivateOrReservedIpv4(host)) {
      return { ok: false, reason: `SSRF blocked: private/reserved IPv4 "${host}" is forbidden.` };
    }
    if (ipKind === 6 && isPrivateOrReservedIpv6(host)) {
      return { ok: false, reason: `SSRF blocked: private/reserved IPv6 "${host}" is forbidden.` };
    }
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}
