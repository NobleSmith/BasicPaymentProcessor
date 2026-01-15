/**
 * @file Loads the shared checkout specification JSON and re-exports it as a
 * typed module. Centralizing the import keeps callers from needing to know the
 * relative path to the JSON asset while still benefiting from TypeScript's
 * static analysis.
 */
import { createRequire } from 'node:module';

// `createRequire` allows ESM files to load CommonJS-style JSON using the same
// resolution logic that Node.js applies to `require` in CJS modules.
const require = createRequire(import.meta.url);

// Reuse the generated `spec.json` type information so downstream imports know
// exactly which properties are available when reading the shared configuration.
const spec = require('../../spec.json') as typeof import('../../spec.json');

export default spec;
