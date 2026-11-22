import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { EmailBinding, Env, SendEmailPayload } from "../src/types.ts";

class FakeD1Statement {
  private readonly db: DatabaseSync;
  private readonly sql: string;
  private readonly params: SQLInputValue[];

  constructor(db: DatabaseSync, sql: string, params: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): FakeD1Statement {
    return new FakeD1Statement(this.db, this.sql, values as SQLInputValue[]);
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    if (colName) return (row[colName] as T) ?? null;
    return { ...row } as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: Record<string, unknown> }> {
    const rows = this.db.prepare(this.sql).all(...this.params) as Array<Record<string, unknown>>;
    return {
      results: rows.map((row) => ({ ...row }) as T),
      success: true,
      meta: {},
    };
  }

  async run(): Promise<{ success: true; meta: { changes: number; last_row_id: number } }> {
    const res = this.db.prepare(this.sql).run(...this.params);
    return {
      success: true,
      meta: {
        changes: Number(res.changes),
        last_row_id: Number(res.lastInsertRowid),
      },
    };
  }
}

export function fakeD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const wrapper = {
    prepare(sql: string) {
      return new FakeD1Statement(db, sql);
    },
    async batch(statements: FakeD1Statement[]) {
      const results = [];
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    },
  };
  return wrapper as unknown as D1Database;
}

export interface EmailRecording {
  sent: SendEmailPayload[];
  forwards: Array<{ rcptTo: string; headers?: Record<string, string> }>;
  binding: EmailBinding;
}

export function createEmailRecorder(): EmailRecording {
  const sent: SendEmailPayload[] = [];
  const forwards: Array<{ rcptTo: string; headers?: Record<string, string> }> = [];
  const binding: EmailBinding = {
    async send(message: SendEmailPayload) {
      sent.push(message);
      return { messageId: `msg_${sent.length}` };
    },
  };
  return { sent, forwards, binding };
}

export function baseEnv(overrides: Partial<Env> = {}): {
  env: Env;
  recorder: EmailRecording;
} {
  const recorder = createEmailRecorder();
  const env: Env = {
    DB: fakeD1(),
    EMAIL: recorder.binding,
    DOMAIN: "skogai.se,skogsund.se",
    DESTINATION: "owner@gmail.com",
    RESEND_API_KEY: "none",
    AUTO_CREATE: "true",
    FORWARD_MODE: "rewrite",
    BLOCK_TRACKERS: "true",
    CODE_IN_SUBJECT: "true",
    BANNER: "true",
    ACCESS_MODE: "none",
    ACCESS_TEAM_DOMAIN: "skogai.cloudflareaccess.com",
    ACCESS_AUD: "",
    ...overrides,
  };
  return { env, recorder };
}

export function rawEmail(
  options: {
    from?: string;
    to?: string;
    subject?: string;
    text?: string;
    html?: string;
    extraHeaders?: string;
  } = {},
): string {
  const from = options.from ?? "Shop <news@shop.com>";
  const to = options.to ?? "shop@skogai.se";
  const subject = options.subject ?? "Hello";
  const text = options.text ?? "Hi there";
  const extra = options.extraHeaders ?? "";
  const headers = `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <m1@shop.com>\r\nMIME-Version: 1.0\r\n${extra}`;
  if (!options.html) {
    return `${headers}Content-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`;
  }
  const boundary = "BOUNDARY42";
  return (
    `${headers}Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n` +
    `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n` +
    `--${boundary}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${options.html}\r\n` +
    `--${boundary}--\r\n`
  );
}

export interface FakeMessageResult {
  message: ForwardableEmailMessage;
  rejected: string | null;
  forwarded: Array<{ rcptTo: string; headers?: Record<string, string> }>;
}

export function fakeMessage(options: {
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  html?: string;
  raw?: string;
  headers?: Record<string, string>;
  extraHeaders?: string;
}): FakeMessageResult {
  const rawString = options.raw ?? rawEmail(options);
  const rawBytes = new TextEncoder().encode(rawString);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(rawBytes);
      controller.close();
    },
  });

  const headerMap = new Headers({
    subject: options.subject ?? "Hello",
    ...(options.headers ?? {}),
  });

  const result: FakeMessageResult = {
    rejected: null,
    forwarded: [],
    message: null as unknown as ForwardableEmailMessage,
  };

  result.message = {
    from: options.from ?? "news@shop.com",
    to: options.to ?? "shop@skogai.se",
    canBeForwarded: true,
    headers: headerMap,
    raw: stream,
    rawSize: rawBytes.byteLength,
    setReject(reason: string) {
      result.rejected = reason;
    },
    async forward(rcptTo: string, headers?: Headers) {
      const hdrObj: Record<string, string> = {};
      headers?.forEach((v, k) => {
        hdrObj[k] = v;
      });
      result.forwarded.push({ rcptTo, headers: hdrObj });
      return { messageId: `fwd_${result.forwarded.length}` };
    },
    async reply() {
      return { messageId: "reply_noop" };
    },
  };

  return result;
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface RsaTestKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string };
}

export async function createRsaTestKey(kid = "kid-1"): Promise<RsaTestKey> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: {
      ...exported,
      kid,
      alg: "RS256",
      use: "sig",
    },
  };
}

export async function signAccessJwt(options: {
  key: RsaTestKey;
  iss?: string;
  aud?: string | string[];
  sub?: string;
  email?: string;
  common_name?: string;
  exp?: number;
  nbf?: number;
  alg?: string;
}): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(
    JSON.stringify({
      alg: options.alg ?? "RS256",
      kid: options.key.kid,
      typ: "JWT",
    }),
  );
  const payloadObj: Record<string, unknown> = {
    iss: options.iss ?? "https://skogai.cloudflareaccess.com",
    aud: options.aud ?? ["aud-tag-123"],
    sub: options.sub ?? "user-123",
    iat: nowSec - 10,
    exp: options.exp ?? nowSec + 300,
  };
  if (options.email !== undefined) payloadObj.email = options.email;
  if (options.common_name !== undefined) payloadObj.common_name = options.common_name;
  if (options.nbf !== undefined) payloadObj.nbf = options.nbf;

  const payload = base64UrlEncode(JSON.stringify(payloadObj));
  const signingInput = new TextEncoder().encode(`${header}.${payload}`);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", options.key.privateKey, signingInput);
  return `${header}.${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
}
