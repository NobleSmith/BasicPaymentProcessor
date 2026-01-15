/**
 * @file Simplified typings for the `helmet` middleware. The server tests only
 * assert that the function is callable and returns middleware, so this stub
 * models just that surface area.
 */
declare module 'helmet' {
  import type { NextFunction, Request, Response } from 'express';

  // Helmet behaves like standard Express middleware in our codebase.
  export type HelmetMiddleware = (req: Request, res: Response, next: NextFunction) => void;

  export default function helmet(): HelmetMiddleware;
}
