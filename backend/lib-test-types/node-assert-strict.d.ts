/**
 * @file Basic declarations for Node's `assert/strict` module. Only the
 * equality helpers used in the idempotency tests are modeled here to keep the
 * lib-test project lightweight.
 */
declare module 'node:assert/strict' {
  const assert: {
    // The tests only call `equal` and `deepEqual`, so those are the functions we expose.
    equal(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
  };
  export default assert;
}
