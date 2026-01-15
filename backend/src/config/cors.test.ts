/**
 * @file Integration tests for the CORS configuration. These tests spin up a
 * miniature Express application to verify that the security critical CORS
 * middleware behaves correctly, ensuring that the checkout service only
 * responds to allowlisted origins.
 */

import assert from 'node:assert/strict';
import express from 'express';
import { request as httpRequest } from 'http';
import type { RequestOptions } from 'http';

import {
  CORS_ORIGIN_FORBIDDEN,
  createCorsErrorHandler,
  createCorsMiddleware,
  parseAllowedOrigins
} from './cors.js';

/**
 * Ensures that the environment variable parser fails fast when the
 * application starts without a valid ALLOWED_ORIGINS configuration.
 */
function testParseAllowedOriginsRequiresValue() {
  assert.throws(() => parseAllowedOrigins(undefined), /ALLOWED_ORIGINS environment variable must be set/);
  assert.throws(
    () => parseAllowedOrigins(' ,  '),
    /ALLOWED_ORIGINS environment variable must list at least one origin/
  );
  console.log('✓ parseAllowedOrigins rejects missing or empty ALLOWED_ORIGINS values');
}

/**
 * Builds a throwaway Express application that mounts the CORS middleware under
 * test so that requests can be issued against the running server.
 */
function createTestApp(allowedOrigins: string[]) {
  const app = express();
  app.use(createCorsMiddleware(allowedOrigins));
  app.use(createCorsErrorHandler());
  app.get('/', (_req, res) => {
    res.send('ok');
  });
  return app;
}

/**
 * Minimal shape of the HTTP response returned by {@link sendGetRequest} so the
 * assertions remain strongly typed.
 */
interface HttpTestResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/**
 * Issues a credentialed GET request to the temporary server and resolves with
 * the parsed response payload.
 */
function sendGetRequest(
  port: number,
  origin: string,
  cookie: string
): Promise<HttpTestResponse> {
  return new Promise((resolve, reject) => {
    // Explicitly type the request options so that editors and the compiler use
    // the lightweight test definitions for Node's HTTP client.
    const requestOptions: RequestOptions = {
      protocol: 'http:',
      hostname: '127.0.0.1',
      port,
      path: '/',
      method: 'GET',
      headers: {
        Origin: origin,
        Cookie: cookie
      }
    };

    const req = httpRequest(requestOptions, (res) => {
      res.setEncoding('utf8');
      let body = '';

      res.on('data', (chunk) => {
        body += chunk;
      });

      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body
        });
      });
    });

    req.on('error', reject);
    req.end();
  });
}

/**
 * Spins up the Express server on a random local port, performs the HTTP
 * request, and ensures the server is torn down after each test case.
 */
async function performRequest(app: ReturnType<typeof createTestApp>, origin: string) {
  const server = app.listen(0);

  await new Promise<void>((resolve) => {
    server.once('listening', resolve);
  });

  const address = server.address();

  if (!address || typeof address === 'string') {
    throw new Error('Failed to determine listening port for test server');
  }

  try {
    return await sendGetRequest(address.port, origin, 'session=abc; Path=/; HttpOnly');
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error?: Error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }
}

/**
 * Validates that a request from a trusted origin succeeds and the appropriate
 * CORS headers are echoed back with credentials enabled.
 */
async function testAllowsCredentialedRequestsFromAllowlistedOrigins() {
  const app = createTestApp(['https://checkout.example']);
  const response = await performRequest(app, 'https://checkout.example');

  assert.equal(response.status, 200);
  assert.equal(response.body, 'ok');
  assert.equal(response.headers['access-control-allow-origin'], 'https://checkout.example');
  assert.equal(response.headers['access-control-allow-credentials'], 'true');
  console.log('✓ allows credentialed requests from allowlisted origins');
}

/**
 * Validates that requests from origins outside the allowlist are rejected with
 * the custom error payload and without exposing CORS headers.
 */
async function testRejectsCredentialedRequestsFromDisallowedOrigins() {
  const app = createTestApp(['https://checkout.example']);
  const response = await performRequest(app, 'https://malicious.example');

  assert.equal(response.status, 403);

  const contentType = response.headers['content-type'];
  const isJson = typeof contentType === 'string' && contentType.includes('application/json');
  const body = isJson ? JSON.parse(response.body) : response.body;

  assert.deepEqual(body, { error: CORS_ORIGIN_FORBIDDEN });
  assert.equal(response.headers['access-control-allow-origin'], undefined);
  assert.equal(response.headers['access-control-allow-credentials'], undefined);
  console.log('✓ rejects credentialed requests from disallowed origins with a 403');
}

void (async () => {
  // Execute the lightweight test harness sequentially so that failures are
  // reported in the same order every time.
  testParseAllowedOriginsRequiresValue();
  await testAllowsCredentialedRequestsFromAllowlistedOrigins();
  await testRejectsCredentialedRequestsFromDisallowedOrigins();
})();
