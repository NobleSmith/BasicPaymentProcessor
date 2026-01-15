/**
 * @file Lightweight declaration for the `cors` package tailored to the needs of
 * the test environment. These types capture only the pieces touched by the
 * CORS configuration unit tests so the suite can compile without pulling in the
 * full DefinitelyTyped dependency tree.
 */
declare module 'cors' {
  import type { NextFunction, Request, Response } from 'express';

  export interface CorsOptions {
    // Options mirror the subset asserted in the tests and runtime checks.
    origin?:
      | boolean
      | string
      | ((origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => void);
    credentials?: boolean;
  }

  // Express-style middleware signature used by our server bootstrap code.
  export type CorsMiddleware = (req: Request, res: Response, next: NextFunction) => void;

  export default function cors(options?: CorsOptions): CorsMiddleware;
}
