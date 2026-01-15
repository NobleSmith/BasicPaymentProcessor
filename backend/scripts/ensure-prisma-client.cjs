const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const runtimePath = path.join(
  process.cwd(),
  'node_modules',
  '@prisma',
  'client',
  'runtime',
  'library.js'
);
const clientPackagePath = path.join(
  process.cwd(),
  'node_modules',
  '@prisma',
  'client',
  'package.json'
);
const databaseUrl = process.env.DATABASE_URL ?? '';

if (!fs.existsSync(clientPackagePath)) {
  console.error(
    'Missing @prisma/client dependency. Run `npm install` in the backend directory before starting the server.'
  );
  process.exit(1);
}

if (!fs.existsSync(runtimePath)) {
  const npxExecutable = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const result = spawnSync(npxExecutable, ['prisma', 'generate'], { stdio: 'inherit' });

  if (result.status !== 0) {
    console.error('Failed to generate Prisma client.');
    process.exit(result.status ?? 1);
  }
}

if (process.env.NODE_ENV !== 'production' && databaseUrl.startsWith('file:')) {
  const sqlitePath = databaseUrl.replace(/^file:/, '');
  if (sqlitePath && !fs.existsSync(sqlitePath)) {
    const npxExecutable = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const result = spawnSync(npxExecutable, ['prisma', 'db', 'push'], { stdio: 'inherit' });

    if (result.status !== 0) {
      console.error('Failed to apply Prisma schema to local database.');
      process.exit(result.status ?? 1);
    }
  }
}
