/**
 * @file Express middleware configuration responsible for enforcing the
 * checkout service's CORS policy. This module centralizes the allowlist logic
 * so that only trusted origins can interact with the API, shielding user
 * credentials and session data from cross-site attacks.
 */

import cors, { CorsOptions } from 'cors';
import type { NextFunction, Request, Response } from 'express';

/**
 * Standardized error code used in JSON responses when the CORS middleware
 * rejects an origin, allowing clients to programmatically detect the failure.
 */
export const CORS_ORIGIN_FORBIDDEN = 'CORS_ORIGIN_FORBIDDEN';

/**
 * Custom error used to indicate that a request originated from a disallowed
 * domain. Throwing a specialized error lets us attach metadata and intercept it
 * downstream without affecting unrelated error handling.
 */
class CorsOriginForbiddenError extends Error {
  readonly status = 403;
  readonly code = CORS_ORIGIN_FORBIDDEN;
  readonly origin: string;

  constructor(origin: string) {
    super(`Origin ${origin} is not allowed by CORS`);
    this.name = 'CorsOriginForbiddenError';
    this.origin = origin;
  }
}

/**
 * Removes whitespace and empty entries from a comma-separated list of origins
 * so the allowlist comparisons can be performed against clean strings.
 */
function normalizeOrigins(raw: string[]): string[] {
  return raw.map((origin) => origin.trim()).filter((origin) => origin.length > 0);
}

/**
 * Parses the ALLOWED_ORIGINS environment variable into a normalized array while
 * enforcing that the configuration is present and meaningful.
 */
export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (raw === undefined) {
    throw new Error('ALLOWED_ORIGINS environment variable must be set');
  }

  const normalized = normalizeOrigins(raw.split(','));

  if (normalized.length === 0) {
    throw new Error('ALLOWED_ORIGINS environment variable must list at least one origin');
  }

  return normalized;
}

/**
 * Builds the cors middleware configuration using a Set for efficient
 * allowlist lookups on every incoming request.
 */
function createCorsOptions(allowedOrigins: readonly string[]): CorsOptions {
  const allowlist = new Set(allowedOrigins);

  return {
    origin(requestOrigin, callback) {
      if (!requestOrigin) {
        callback(null, true);
        return;
      }

      if (allowlist.has(requestOrigin)) {
        callback(null, true);
        return;
      }

      callback(new CorsOriginForbiddenError(requestOrigin));
    },
    credentials: true
  } satisfies CorsOptions;
}

/**
 * Runtime type guard that identifies errors thrown by the CORS middleware so
 * the error handler can make targeted decisions about the response payload.
 */
function isCorsOriginForbiddenError(err: unknown): err is CorsOriginForbiddenError {
  return err instanceof CorsOriginForbiddenError || Boolean((err as { code?: unknown })?.code === CORS_ORIGIN_FORBIDDEN);
}

/**
 * Creates the configured CORS middleware instance that will validate request
 * origins against the allowlist and expose the appropriate headers when
 * allowed.
 */
export function createCorsMiddleware(allowedOrigins: readonly string[]) {
  return cors(createCorsOptions(allowedOrigins));
}

/**
 * Express error-handling middleware that translates the custom CORS error into
 * a 403 JSON response while deferring any unrelated errors to the global
 * handler chain.
 */
export function createCorsErrorHandler() {
  return function handleCorsError(err: unknown, _req: Request, res: Response, next: NextFunction) {
    if (isCorsOriginForbiddenError(err)) {
      res.status(403).json({ error: CORS_ORIGIN_FORBIDDEN });
      return;
    }

    next(err);
  };
}
