/**
 * @file Ambient declarations for third-party packages without TypeScript
 * definitions. These types unblock imports in {@link ../server.ts} and related
 * middleware modules.
 */

declare module 'helmet' {
  import type { RequestHandler } from 'express';
  const helmet: (options?: Record<string, unknown>) => RequestHandler;
  export default helmet;
}

declare module 'express-rate-limit' {
  import type { RequestHandler } from 'express';
  type Options = {
    windowMs?: number;
    max?: number;
    limit?: number;
    standardHeaders?: boolean;
    legacyHeaders?: boolean;
    message?: unknown;
  };
  const rateLimit: (options?: Options) => RequestHandler;
  export default rateLimit;
}
