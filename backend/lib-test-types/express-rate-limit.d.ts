/**
 * @file Stub typings for `express-rate-limit` consumed by the rate limiter
 * configuration tests. Only the fields that appear in the server bootstrap and
 * assertions are modeled here, keeping the test type suite compact.
 */
declare module 'express-rate-limit' {
  import type { NextFunction, Request, Response } from 'express';

  export interface RateLimitRequestHandler {
    // Express-compatible middleware used by our routers.
    (req: Request, res: Response, next: NextFunction): void;
  }

  export interface RateLimitOptions {
    // These options reflect the configuration touched in server.ts.
    windowMs?: number;
    max?: number;
    standardHeaders?: boolean;
    legacyHeaders?: boolean;
  }

  export default function rateLimit(options: RateLimitOptions): RateLimitRequestHandler;
}
