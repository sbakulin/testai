import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  // База открыта и у сервиса, и у скриптов: ждём снятия блокировки, а не падаем сразу
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

export function migrate(db: DatabaseSync): void {
  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
}

const depth = new WeakMap<DatabaseSync, number>();

/**
 * Выполняет fn в одной транзакции; при исключении откатывает.
 * Если транзакция уже открыта, fn выполняется внутри неё: коммит и откат за внешним вызовом.
 */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  const level = depth.get(db) ?? 0;
  depth.set(db, level + 1);
  try {
    if (level > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // исходная ошибка важнее ошибки отката
      }
      throw err;
    }
  } finally {
    depth.set(db, level);
  }
}
