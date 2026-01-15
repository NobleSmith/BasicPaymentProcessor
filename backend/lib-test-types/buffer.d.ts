/**
 * @file Minimal Buffer typings used by tests that execute in a pared-down
 * TypeScript environment. The actual backend relies on Node's full definitions,
 * but the lib test harness only needs a subset covering the APIs under test.
 */
type Buffer = Uint8Array & {
  toString(encoding?: string): string;
};

interface BufferConstructor {
  // Provide the handful of static helpers our unit tests interact with.
  from(input: string, encoding?: string): Buffer;
  isBuffer(value: unknown): value is Buffer;
}

declare const Buffer: BufferConstructor;
