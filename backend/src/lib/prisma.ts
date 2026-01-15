/**
 * @file Prisma client singleton that provides database access across the
 * application. Shared by routes such as checkout and the webhook handlers.
 */

import { PrismaClient } from '@prisma/client';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';

/**
 * Singleton Prisma client instance reused by the various routers to persist
 * buyers, orders, and marketing state.
 */
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error('DATABASE_URL is not set');
}

const sqlitePath = databaseUrl.startsWith('file:')
  ? databaseUrl.replace(/^file:/, '')
  : databaseUrl;
const adapter = new PrismaBetterSqlite3({ url: sqlitePath });

export const prisma = new PrismaClient({ adapter });
export default prisma;
