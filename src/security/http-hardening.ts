import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { PlatformTelemetry } from './telemetry.ts';

export interface TracedRequest extends Request {
  traceId?: string;
}

const VALID_TRACE_ID = /^[a-zA-Z0-9._-]{8,64}$/;
const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function classifyRouteGroup(path: string): string {
  if (path.startsWith('/api/portal')) return 'api_portal';
  if (path.startsWith('/api/intake')) return 'api_intake';
  if (path.startsWith('/api/dispatch')) return 'api_dispatch';
  if (path.startsWith('/api/closure')) return 'api_closure';
  if (path.startsWith('/api/privacy')) return 'api_privacy';
  if (path.startsWith('/api/voice')) return 'api_voice';
  if (path.startsWith('/api/agent')) return 'api_agent';
  if (path.startsWith('/api/inngest')) return 'api_inngest';
  if (path.startsWith('/api/auth')) return 'api_auth';
  if (path.startsWith('/api/platform')) return 'api_platform';
  if (path.startsWith('/api/')) return 'api_legacy';
  return 'static_or_page';
}

/**
 * Assigns or propagates a validated X-Trace-Id header and records observed route latency
 * and redacted request telemetry on response finish.
 */
export function createTraceIdMiddleware(telemetry: PlatformTelemetry): RequestHandler {
  return (req: TracedRequest, res: Response, next: NextFunction) => {
    const incoming = String(req.headers['x-trace-id'] || req.headers['x-correlation-id'] || '').trim();
    const traceId = VALID_TRACE_ID.test(incoming)
      ? incoming
      : `trc_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;
    req.traceId = traceId;
    res.setHeader('X-Trace-Id', traceId);

    const start = performance.now();
    res.on('finish', () => {
      const durationMs = performance.now() - start;
      const group = classifyRouteGroup(req.path || '/');
      const isError = res.statusCode >= 500;
      telemetry.recordLatency(group, durationMs, isError);
      if (group.startsWith('api_') && (isError || res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 429)) {
        telemetry.logger.warn(
          'http.security_or_error_response',
          {
            method: req.method,
            path: req.path,
            statusCode: res.statusCode,
            durationMs: Math.round(durationMs * 100) / 100
          },
          traceId
        );
      }
    });

    next();
  };
}

/**
 * Defense-in-depth CSRF Origin / Fetch Metadata protection for cookie-authenticated
 * browser mutations. Exempts HMAC-signed webhook endpoints (/api/inngest).
 */
export function createCsrfOriginGuard(options: {
  readonly allowedOrigins?: readonly string[];
  readonly telemetry?: PlatformTelemetry;
} = {}): RequestHandler {
  const allowed = new Set(
    (options.allowedOrigins ?? [])
      .map((o) => {
        try {
          return new URL(o).origin.toLowerCase();
        } catch {
          return '';
        }
      })
      .filter(Boolean)
  );

  return (req: TracedRequest, res: Response, next: NextFunction) => {
    if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) return next();
    if (req.path.startsWith('/api/inngest')) return next();

    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (secFetchSite === 'cross-site') {
      options.telemetry?.logger.warn(
        'security.csrf_blocked_fetch_site',
        { method: req.method, path: req.path, secFetchSite },
        req.traceId ?? null
      );
      return res.status(403).json({ error: 'Forbidden: cross-site state-changing request rejected (CSRF guard).' });
    }

    const originHeader = String(req.headers.origin || '').trim();
    if (originHeader) {
      let originNorm: string;
      try {
        originNorm = new URL(originHeader).origin.toLowerCase();
      } catch {
        return res.status(403).json({ error: 'Forbidden: invalid Origin header.' });
      }

      const host = String(req.headers.host || '').trim().toLowerCase();
      const sameHostHttp = host ? `http://${host}` : '';
      const sameHostHttps = host ? `https://${host}` : '';
      const isAllowed =
        originNorm === sameHostHttp || originNorm === sameHostHttps || allowed.has(originNorm);

      if (!isAllowed) {
        options.telemetry?.logger.warn(
          'security.csrf_blocked_origin',
          { method: req.method, path: req.path, origin: originNorm },
          req.traceId ?? null
        );
        return res.status(403).json({ error: 'Forbidden: cross-origin state-changing request rejected (CSRF guard).' });
      }
    }

    next();
  };
}

export interface RateLimiterController {
  readonly middleware: RequestHandler;
  reset(): void;
}

/**
 * Memory-bounded fixed-window rate limiter with standard RateLimit headers and Retry-After.
 */
export function createRateLimiter(options: {
  readonly windowMs: number;
  readonly maxRequests: number;
  readonly keyPrefix?: string;
  readonly skip?: (req: Request) => boolean;
  readonly telemetry?: PlatformTelemetry;
}): RateLimiterController {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  const prefix = options.keyPrefix ?? 'rl';

  const middleware: RequestHandler = (req: TracedRequest, res: Response, next: NextFunction) => {
    if (options.skip?.(req)) return next();

    const now = Date.now();
    // Opportunistic bound to avoid unbounded memory growth under IP-spray attacks
    if (buckets.size > 10_000) {
      for (const [k, v] of buckets.entries()) {
        if (v.resetAt <= now) buckets.delete(k);
      }
    }

    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${prefix}:${ip}`;
    const existing = buckets.get(key);
    const bucket =
      !existing || existing.resetAt <= now
        ? { count: 1, resetAt: now + options.windowMs }
        : { count: existing.count + 1, resetAt: existing.resetAt };
    buckets.set(key, bucket);

    const remaining = Math.max(0, options.maxRequests - bucket.count);
    res.setHeader('RateLimit-Limit', String(options.maxRequests));
    res.setHeader('RateLimit-Remaining', String(remaining));

    if (bucket.count > options.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      options.telemetry?.logger.warn(
        'security.rate_limit_exceeded',
        { prefix, path: req.path, retryAfterSec },
        req.traceId ?? null
      );
      return res.status(429).json({
        error: 'Too many requests. Please slow down and retry shortly.',
        retryAfterSeconds: retryAfterSec
      });
    }

    next();
  };

  return {
    middleware,
    reset() {
      buckets.clear();
    }
  };
}

/**
 * Strict Content-Security-Policy configuration for Helmet (zero unsafe-inline scripts).
 */
export function buildStrictHelmetOptions() {
  return {
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'script-src-attr': ["'none'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'blob:', 'data:'],
        'media-src': ["'self'", 'blob:', 'data:'],
        'connect-src': ["'self'", 'ws:', 'wss:'],
        'font-src': ["'self'", 'data:'],
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"],
        'upgrade-insecure-requests': null
      }
    },
    crossOriginEmbedderPolicy: false
  };
}
