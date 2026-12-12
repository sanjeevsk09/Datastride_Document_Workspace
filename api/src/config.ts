import path from 'path';
import dotenv from 'dotenv';

dotenv.config();

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env ${name} must be a number`);
  return n;
}

export const config = {
  mongoUrl: process.env.MONGO_URL ?? 'mongodb://localhost:27017/docworkspace',
  port: num('PORT', 4000),
  storageDir: path.resolve(process.env.STORAGE_DIR ?? './storage'),
  trashRetentionDays: num('TRASH_RETENTION_DAYS', 7),
  purgeIntervalMinutes: num('PURGE_INTERVAL_MINUTES', 60),
  sessionTtlHours: num('SESSION_TTL_HOURS', 12),
  seedOnStart: process.env.SEED_ON_START === 'true',
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  maxFileBytes: 5 * 1024 * 1024,
  /** Temporary link duration bounds, in minutes (UI offers presets 1m/15m/1h/24h). */
  linkMinMinutes: 1,
  linkMaxMinutes: 7 * 24 * 60,
};
