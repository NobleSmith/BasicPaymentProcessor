/**
 * @file Lightweight tests validating the idempotency middleware in
 * {@link ./idempotency.ts}. The helpers here simulate Express request/response
 * objects to confirm that cached responses are replayed correctly and TTL
 * expiration works as expected.
 */

import assert from 'node:assert/strict';

import { configureIdempotencyCache, idempotency } from './idempotency.js';

type HeaderValue = string | number | string[];

/**
 * Minimal mock request implementation that supports the `header` lookup used
 * by the middleware under test.
 */
class MockRequest {
  private readonly headers: Record<string, string>;

  constructor(headers: Record<string, string | undefined>) {
    this.headers = {};
    for (const [name, value] of Object.entries(headers)) {
      if (value !== undefined) {
        this.headers[name.toLowerCase()] = value;
      }
    }
  }

  header(name: string): string | undefined {
    return this.headers[name.toLowerCase()];
  }
}

/**
 * Mock response object used to capture status codes, headers, and JSON bodies
 * produced by the middleware. Mirrors the Express API surface leveraged in the
 * tests.
 */
class MockResponse {
  statusCode = 200;
  headers: Record<string, HeaderValue> = {};
  body: unknown;
  jsonCalls = 0;

  status(code: number) {
    this.statusCode = code;
    return this;
  }

  set(field: string | Record<string, HeaderValue>, value?: HeaderValue) {
    if (typeof field === 'string') {
      if (value !== undefined) {
        this.headers[field.toLowerCase()] = value;
      }
    } else {
      for (const [name, headerValue] of Object.entries(field)) {
        if (headerValue !== undefined) {
          this.headers[name.toLowerCase()] = headerValue;
        }
      }
    }
    return this;
  }

  getHeaders() {
    return { ...this.headers };
  }

  json(body: unknown) {
    this.jsonCalls += 1;
    this.body = body;
    this.set('content-type', 'application/json; charset=utf-8');
    return this;
  }
}

/**
 * Generates a unique idempotency key for each simulated request flow.
 */
function createKey() {
  return `test-${Date.now()}-${Math.random()}`;
}

/**
 * Promise-based sleep helper to control time-dependent TTL assertions.
 */
function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Ensures error responses are cached with their original metadata so repeated
 * requests immediately receive the stored payload.
 */
function testCachedErrorResponsePreservesStatusAndHeaders() {
  configureIdempotencyCache({ maxSize: 10, ttlMs: 60_000 });

  const key = createKey();
  const firstRequest = new MockRequest({ 'idempotency-key': key });
  const firstResponse = new MockResponse();
  let firstNextCalled = false;

  idempotency(
    firstRequest as unknown as import('express').Request,
    firstResponse as unknown as import('express').Response,
    (() => {
      firstNextCalled = true;
    }) as import('express').NextFunction
  );

  assert.equal(firstNextCalled, true);

  firstResponse.status(400).set('x-idempotency-cache', 'hit-once').json({ error: 'nope' });

  const secondRequest = new MockRequest({ 'idempotency-key': key });
  const secondResponse = new MockResponse();
  let secondNextCalled = false;

  idempotency(
    secondRequest as unknown as import('express').Request,
    secondResponse as unknown as import('express').Response,
    (() => {
      secondNextCalled = true;
    }) as import('express').NextFunction
  );

  assert.equal(secondNextCalled, false);
  assert.equal(secondResponse.statusCode, 400);
  assert.deepEqual(secondResponse.body, { error: 'nope' });
  assert.equal(secondResponse.headers['x-idempotency-cache'], 'hit-once');
  assert.equal(secondResponse.jsonCalls, 1);

  const thirdRequest = new MockRequest({ 'idempotency-key': key });
  const thirdResponse = new MockResponse();
  let thirdNextCalled = false;

  idempotency(
    thirdRequest as unknown as import('express').Request,
    thirdResponse as unknown as import('express').Response,
    (() => {
      thirdNextCalled = true;
    }) as import('express').NextFunction
  );

  assert.equal(thirdNextCalled, false);
  assert.equal(thirdResponse.statusCode, 400);
  assert.deepEqual(thirdResponse.body, { error: 'nope' });
  assert.equal(thirdResponse.headers['x-idempotency-cache'], 'hit-once');
  assert.equal(thirdResponse.jsonCalls, 1);
}

/**
 * Verifies that cached responses expire after the configured TTL and that new
 * requests repopulate the cache with fresh payloads.
 */
async function testCachedResponsesAreEvictedAfterTtlExpiry() {
  configureIdempotencyCache({ maxSize: 5, ttlMs: 30 });

  const key = createKey();
  const firstRequest = new MockRequest({ 'idempotency-key': key });
  const firstResponse = new MockResponse();
  let firstNextCalled = false;

  idempotency(
    firstRequest as unknown as import('express').Request,
    firstResponse as unknown as import('express').Response,
    (() => {
      firstNextCalled = true;
    }) as import('express').NextFunction
  );

  assert.equal(firstNextCalled, true);

  firstResponse.status(202).set('x-idempotency-cache', 'fresh').json({ ok: 'first' });

  const cachedResponse = new MockResponse();
  let cachedNextCalled = false;

  idempotency(
    new MockRequest({ 'idempotency-key': key }) as unknown as import('express').Request,
    cachedResponse as unknown as import('express').Response,
    (() => {
      cachedNextCalled = true;
    }) as import('express').NextFunction
  );

  assert.equal(cachedNextCalled, false);
  assert.equal(cachedResponse.statusCode, 202);
  assert.deepEqual(cachedResponse.body, { ok: 'first' });
  assert.equal(cachedResponse.headers['x-idempotency-cache'], 'fresh');
  assert.equal(cachedResponse.jsonCalls, 1);

  await delay(50);

  const expiredResponse = new MockResponse();
  let expiredNextCalled = false;

  idempotency(
    new MockRequest({ 'idempotency-key': key }) as unknown as import('express').Request,
    expiredResponse as unknown as import('express').Response,
    (() => {
      expiredNextCalled = true;
    }) as import('express').NextFunction
  );

  assert.equal(expiredNextCalled, true);

  expiredResponse.status(201).set('x-idempotency-cache', 'refreshed').json({ ok: 'second' });

  const refreshedResponse = new MockResponse();
  let refreshedNextCalled = false;

  idempotency(
    new MockRequest({ 'idempotency-key': key }) as unknown as import('express').Request,
    refreshedResponse as unknown as import('express').Response,
    (() => {
      refreshedNextCalled = true;
    }) as import('express').NextFunction
  );

  assert.equal(refreshedNextCalled, false);
  assert.equal(refreshedResponse.statusCode, 201);
  assert.deepEqual(refreshedResponse.body, { ok: 'second' });
  assert.equal(refreshedResponse.headers['x-idempotency-cache'], 'refreshed');
  assert.equal(refreshedResponse.jsonCalls, 1);
}

/**
 * Entry point that executes the ad-hoc assertions sequentially so console
 * output remains deterministic.
 */
async function run() {
  testCachedErrorResponsePreservesStatusAndHeaders();
  console.log('✓ idempotency middleware replays cached 400 responses with status and headers intact');

  await testCachedResponsesAreEvictedAfterTtlExpiry();
  console.log('✓ idempotency middleware evicts stale cache entries and refreshes responses after TTL expiry');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
