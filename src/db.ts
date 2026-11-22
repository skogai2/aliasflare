import type { AliasRow, ContactRow, LatestCodeRow, MessageRow, StoreStats } from "./types.ts";
import { randomString } from "./util.ts";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS aliases (id INTEGER PRIMARY KEY AUTOINCREMENT, address TEXT NOT NULL UNIQUE, note TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, auto INTEGER NOT NULL DEFAULT 0, forwarded INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0, replied INTEGER NOT NULL DEFAULT 0, last_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, alias_id INTEGER NOT NULL REFERENCES aliases(id) ON DELETE CASCADE, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', token TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (alias_id, email))`,
  `CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, alias_id INTEGER, direction TEXT NOT NULL, peer TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '', code TEXT, pixels INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE INDEX IF NOT EXISTS idx_messages_alias ON messages(alias_id, id)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_code ON messages(code, id)`,
];

const ready = new WeakSet<D1Database>();
const MAX_MESSAGES = 1000;

export async function ensureSchema(db: D1Database | undefined): Promise<void> {
  if (!db) {
    throw new Error("D1 binding `DB` is missing. Check cloudflare.config.ts.");
  }
  if (ready.has(db)) return;
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  ready.add(db);
}

export interface LogEntry {
  alias_id?: number | null;
  direction: string;
  peer?: string;
  subject?: string;
  code?: string | null;
  pixels?: number;
  detail?: string;
}

export class Store {
  readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async init(): Promise<this> {
    await ensureSchema(this.db);
    return this;
  }

  async ping(): Promise<void> {
    await this.db.prepare("SELECT 1 AS ok").first();
  }

  getAlias(address: string): Promise<AliasRow | null> {
    return this.db
      .prepare("SELECT * FROM aliases WHERE address = ?")
      .bind(address.toLowerCase())
      .first<AliasRow>();
  }

  getAliasById(id: number | string): Promise<AliasRow | null> {
    return this.db
      .prepare("SELECT * FROM aliases WHERE id = ?")
      .bind(Number(id))
      .first<AliasRow>();
  }

  async listAliases(options: { q?: string; limit?: number | string } = {}): Promise<AliasRow[]> {
    const q = String(options.q ?? "").toLowerCase();
    const like = `%${q}%`;
    const limit = Math.max(1, Math.min(Number(options.limit) || 200, 1000));
    const result = await this.db
      .prepare(
        "SELECT * FROM aliases WHERE address LIKE ? OR lower(note) LIKE ? ORDER BY id DESC LIMIT ?",
      )
      .bind(like, like, limit)
      .all<AliasRow>();
    return result.results ?? [];
  }

  async createAlias(address: string, note = "", auto: number | boolean = 0): Promise<AliasRow | null> {
    const normalized = address.toLowerCase();
    await this.db
      .prepare("INSERT INTO aliases (address, note, auto) VALUES (?, ?, ?)")
      .bind(normalized, String(note).slice(0, 200), auto ? 1 : 0)
      .run();
    return this.getAlias(normalized);
  }

  async updateAlias(
    id: number | string,
    patch: { enabled?: boolean; note?: string },
  ): Promise<AliasRow | null> {
    const existing = await this.getAliasById(id);
    if (!existing) return null;
    await this.db
      .prepare("UPDATE aliases SET enabled = ?, note = ? WHERE id = ?")
      .bind(
        patch.enabled === undefined ? existing.enabled : patch.enabled ? 1 : 0,
        patch.note === undefined ? existing.note : String(patch.note).slice(0, 200),
        existing.id,
      )
      .run();
    return this.getAliasById(existing.id);
  }

  async deleteAlias(id: number | string): Promise<void> {
    const numericId = Number(id);
    await this.db.batch([
      this.db.prepare("DELETE FROM contacts WHERE alias_id = ?").bind(numericId),
      this.db.prepare("DELETE FROM messages WHERE alias_id = ?").bind(numericId),
      this.db.prepare("DELETE FROM aliases WHERE id = ?").bind(numericId),
    ]);
  }

  async bump(id: number, column: "forwarded" | "blocked" | "replied"): Promise<void> {
    const sql =
      column === "forwarded"
        ? "UPDATE aliases SET forwarded = forwarded + 1, last_at = datetime('now') WHERE id = ?"
        : column === "blocked"
          ? "UPDATE aliases SET blocked = blocked + 1, last_at = datetime('now') WHERE id = ?"
          : "UPDATE aliases SET replied = replied + 1, last_at = datetime('now') WHERE id = ?";
    try {
      await this.db.prepare(sql).bind(id).run();
    } catch (err) {
      console.error("bump failed", err);
    }
  }

  async contactFor(aliasId: number, email: string, name = ""): Promise<ContactRow> {
    const normalized = email.toLowerCase();
    const found = await this.db
      .prepare("SELECT * FROM contacts WHERE alias_id = ? AND email = ?")
      .bind(aliasId, normalized)
      .first<ContactRow>();
    if (found) return found;

    const token = randomString(16);
    await this.db
      .prepare("INSERT OR IGNORE INTO contacts (alias_id, email, name, token) VALUES (?, ?, ?, ?)")
      .bind(aliasId, normalized, String(name).slice(0, 120), token)
      .run();
    const inserted = await this.db
      .prepare("SELECT * FROM contacts WHERE alias_id = ? AND email = ?")
      .bind(aliasId, normalized)
      .first<ContactRow>();
    if (!inserted) {
      throw new Error("Failed to resolve reverse-alias contact");
    }
    return inserted;
  }

  contactByToken(token: string): Promise<ContactRow | null> {
    return this.db
      .prepare("SELECT * FROM contacts WHERE token = ?")
      .bind(token.toLowerCase())
      .first<ContactRow>();
  }

  async log(entry: LogEntry): Promise<void> {
    try {
      await this.insertLog(entry);
    } catch (err) {
      console.error("log failed", err);
    }
  }

  private async insertLog(entry: LogEntry): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO messages (alias_id, direction, peer, subject, code, pixels, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        entry.alias_id ?? null,
        entry.direction,
        String(entry.peer ?? "").slice(0, 200),
        String(entry.subject ?? "").slice(0, 300),
        entry.code ?? null,
        entry.pixels ?? 0,
        String(entry.detail ?? "").slice(0, 500),
      )
      .run();

    await this.db
      .prepare("DELETE FROM messages WHERE id <= (SELECT id FROM messages ORDER BY id DESC LIMIT 1 OFFSET ?)")
      .bind(MAX_MESSAGES)
      .run();
  }

  async listMessages(options: { alias_id?: number | string | null; limit?: number | string } = {}): Promise<MessageRow[]> {
    const lim = Math.max(1, Math.min(Number(options.limit) || 50, 500));
    const base =
      "SELECT m.*, a.address AS alias FROM messages m LEFT JOIN aliases a ON a.id = m.alias_id ";
    const stmt = options.alias_id
      ? this.db
          .prepare(`${base}WHERE m.alias_id = ? ORDER BY m.id DESC LIMIT ?`)
          .bind(Number(options.alias_id), lim)
      : this.db.prepare(`${base}ORDER BY m.id DESC LIMIT ?`).bind(lim);
    const result = await stmt.all<MessageRow>();
    return result.results ?? [];
  }

  latestCode(options: { address?: string; sinceMinutes?: number | string } = {}): Promise<LatestCodeRow | null> {
    const mins = Math.max(1, Math.min(Number(options.sinceMinutes) || 30, 1440));
    const modifier = `-${mins} minutes`;
    const base =
      "SELECT m.code, m.peer, m.subject, m.created_at, a.address AS alias FROM messages m JOIN aliases a ON a.id = m.alias_id " +
      "WHERE m.code IS NOT NULL AND m.direction = 'in' AND m.created_at >= datetime('now', ?) ";
    if (options.address) {
      return this.db
        .prepare(`${base}AND a.address = ? ORDER BY m.id DESC LIMIT 1`)
        .bind(modifier, options.address.toLowerCase())
        .first<LatestCodeRow>();
    }
    return this.db
      .prepare(`${base}ORDER BY m.id DESC LIMIT 1`)
      .bind(modifier)
      .first<LatestCodeRow>();
  }

  async stats(): Promise<StoreStats> {
    const row = await this.db
      .prepare(
        "SELECT COUNT(*) AS aliases, COALESCE(SUM(enabled),0) AS enabled, COALESCE(SUM(forwarded),0) AS forwarded, COALESCE(SUM(blocked),0) AS blocked, COALESCE(SUM(replied),0) AS replied FROM aliases",
      )
      .first<StoreStats>();
    return (
      row ?? {
        aliases: 0,
        enabled: 0,
        forwarded: 0,
        blocked: 0,
        replied: 0,
      }
    );
  }
}
