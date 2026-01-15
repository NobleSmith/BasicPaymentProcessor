/**
 * @file Focused declaration of the Express interfaces referenced in unit tests
 * and lightweight server harnesses. Using a trimmed type surface keeps the
 * TypeScript compilation time low while still documenting the contracts the
 * tests rely on.
 */
declare module 'express' {
  import type { IncomingHttpHeaders } from 'http';

  export interface Request {
    // Methods/properties accessed by middleware under test.
    header(name: string): string | undefined;
    headers: IncomingHttpHeaders;
    body?: unknown;
  }

  export interface Response {
    // Minimal subset used by the idempotency middleware mocks.
    statusCode: number;
    status(code: number): this;
    set(field: string | Record<string, string | number | string[]>, value?: string | number | string[]): this;
    json(body: unknown): this;
    send(body: unknown): this;
    getHeaders(): Record<string, string | number | string[]>;
  }

  export type NextFunction = (err?: unknown) => void;

  export interface Router {
    // Routers only need to support POST for the webhook handler tests.
    post(path: string, handler: (req: Request, res: Response, next: NextFunction) => unknown): this;
  }

  export interface Application {
    // Application surface reproduced for the bootstrapped Express server.
    use(...handlers: unknown[]): this;
    get(path: string, handler: (req: Request, res: Response) => unknown): this;
    listen(port: number | string, callback?: () => void): Server;
  }

  export interface Server {
    // Lifecycle hooks touched during test cleanup.
    once(event: 'listening', listener: () => void): this;
    address(): { port: number } | null;
    close(callback?: (err?: Error) => void): void;
  }

  export function Router(): Router;
  export function json(options?: { limit?: string | number }): unknown;
  export function raw(options?: { type?: string }): unknown;

  export default function express(): Application;
}
