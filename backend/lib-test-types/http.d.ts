/**
 * @file Reduced Node.js `http` module typings. They satisfy the imports used by
 * Express and internal middleware tests without pulling the full Node type
 * definitions into the isolated lib-test TypeScript project.
 */
declare module 'http' {
  export interface OutgoingHttpHeaders {
    // Header names map to string-like values; undefined omits the header.
    [header: string]: number | string | string[] | undefined;
  }

  export interface IncomingHttpHeaders {
    [header: string]: string | string[] | undefined;
  }

  export interface IncomingMessage {
    // Members exercised by the fetch polyfill tests.
    statusCode?: number;
    headers: IncomingHttpHeaders;
    setEncoding(encoding: string): void;
    on(event: 'data', listener: (chunk: string) => void): this;
    on(event: 'end', listener: () => void): this;
  }

  export interface ClientRequest {
    // Requests expose an error handler and completion method in the tests.
    on(event: 'error', listener: (error: Error) => void): this;
    end(): void;
  }

  export interface RequestOptions {
    protocol?: string;
    hostname?: string;
    port?: number;
    path?: string;
    method?: string;
    headers?: OutgoingHttpHeaders;
  }

  // Node's `request` helper is the only function invoked by the HTTP client shim.
  export function request(options: RequestOptions, callback: (res: IncomingMessage) => void): ClientRequest;
}
