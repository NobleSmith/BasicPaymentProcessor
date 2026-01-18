/**
 * @file Implements the Express idempotency middleware used by
 * {@link ../server.ts} and exercised in {@link ./idempotency.test.ts}. The
 * module manages an in-memory cache that stores JSON responses keyed by
 * `Idempotency-Key` headers so repeated POST or PUT requests can be safely
 * replayed without executing business logic twice.
 */

import type { Request, Response, NextFunction } from 'express';
import type { OutgoingHttpHeaders } from 'http';
import LRUCache from 'lru-cache';

interface CachedResponse {
  status: number;
  headers: OutgoingHttpHeaders;
  body: unknown;
}

interface CacheConfig {
  maxSize: number;
  ttlMs: number;
}

export interface IdempotencyCacheConfiguration {
  maxSize?: number;
  ttlMs?: number;
}

const DEFAULT_MAX_SIZE = 1_000;
const DEFAULT_TTL_MS = 5 * 60 * 1_000;

/**
 * Parses a positive integer value from an environment string. Used during
 * startup to honor overrides for cache sizing.
 */
function parsePositiveInteger(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.floor(parsed);
}

/**
 * Parses a non-negative integer while tolerating undefined configuration
 * values. Supports TTL overrides where zero disables expiration.
 */
function parseNonNegativeInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.floor(parsed);
}

const envMaxSize = parsePositiveInteger(process.env.IDEMPOTENCY_CACHE_MAX);
const envTtlMs = parseNonNegativeInteger(process.env.IDEMPOTENCY_CACHE_TTL_MS);

const baseCacheConfig: CacheConfig = {
  maxSize: envMaxSize ?? DEFAULT_MAX_SIZE,
  ttlMs: envTtlMs !== undefined ? envTtlMs : DEFAULT_TTL_MS,
};

/**
 * Constructs an LRU cache instance respecting the provided size and TTL.
 * Invoked during initialization and whenever
 * {@link configureIdempotencyCache} updates runtime settings.
 */
function createCache(config: CacheConfig) {
  return new LRUCache<string, CachedResponse>({
    max: config.maxSize,
    ttl: config.ttlMs,
  });
}

let store = createCache(baseCacheConfig);

/**
 * Normalizes user-supplied cache configuration to ensure sane numeric values
 * are applied, falling back to defaults when the overrides are invalid.
 */
function normalizeCacheConfig(configuration: IdempotencyCacheConfiguration): CacheConfig {
  const maxSizeValue =
    configuration.maxSize !== undefined
      ? Math.floor(configuration.maxSize)
      : baseCacheConfig.maxSize;
  const ttlValue =
    configuration.ttlMs !== undefined ? Math.floor(configuration.ttlMs) : baseCacheConfig.ttlMs;

  const maxSize = Number.isFinite(maxSizeValue) && maxSizeValue > 0 ? maxSizeValue : baseCacheConfig.maxSize;
  const ttlMs = Number.isFinite(ttlValue) && ttlValue >= 0 ? ttlValue : baseCacheConfig.ttlMs;

  return { maxSize, ttlMs };
}

/**
 * Allows tests and bootstrap code to reconfigure the middleware's internal
 * cache. Used by {@link ./idempotency.test.ts} to simulate different cache
 * policies.
 */
export function configureIdempotencyCache(configuration: IdempotencyCacheConfiguration = {}) {
  store = createCache(normalizeCacheConfig(configuration));
}

/**
 * Express middleware that enforces idempotent behavior for POST/PUT requests.
 * Registered in {@link ../server.ts}, it caches JSON responses keyed by the
 * `Idempotency-Key` header and replays stored payloads when identical requests
 * are retried.
 */
export function idempotency(req: Request, res: Response, next: NextFunction) {
  const key = req.header('Idempotency-Key');
  if (!key) return next();
  // Request-level replay protection: this covers client retries and is separate
  // from webhook receipt dedupe handled at the database layer.
  const cached = store.get(key);
  if (cached !== undefined) {
    const response = res.status(cached.status);
    if (Object.keys(cached.headers).length > 0) {
      response.set(cached.headers as Record<string, string | number | string[]>);
    }
    return response.json(cached.body);
  }
  const original = res.json.bind(res);
  // Override res.json to capture the full response after it is sent so future
  // identical requests can be replayed from memory with matching status and headers.
  res.json = (body: any) => {
    const result = original(body);
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(res.getHeaders())) {
      if (value !== undefined) {
        headers[name] = value;
      }
    }
    store.set(key, {
      status: res.statusCode,
      headers,
      body,
    });
    return result;
  };
  next();
}
