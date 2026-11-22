export type ForwardMode = "rewrite" | "passthrough";
export type AccessMode = "enforce" | "none";
export type OutboundMode = "cloudflare" | "resend" | "none";

export interface EmailAttachmentInput {
  filename: string;
  content: string;
  type: string;
  disposition: "attachment" | "inline";
  contentId?: string;
}

export interface SendEmailPayload {
  to: string;
  from: string | { email: string; name?: string };
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string;
  attachments?: EmailAttachmentInput[];
  headers?: Record<string, string>;
}

export interface SendEmailResult {
  messageId?: string;
}

export interface EmailBinding {
  send(message: SendEmailPayload): Promise<SendEmailResult | void>;
}

export interface Env {
  DB: D1Database;
  EMAIL?: EmailBinding;
  DOMAIN: string;
  DESTINATION: string;
  RESEND_API_KEY?: string;
  AUTO_CREATE?: string;
  FORWARD_MODE?: string;
  BLOCK_TRACKERS?: string;
  CODE_IN_SUBJECT?: string;
  BANNER?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_MODE?: string;
}

export interface AccessIdentity {
  authenticated: boolean;
  mode: AccessMode;
  sub: string;
  email: string;
  aud: string[];
  iss?: string;
}

export interface AliasRow {
  id: number;
  address: string;
  note: string;
  enabled: number;
  auto: number;
  forwarded: number;
  blocked: number;
  replied: number;
  last_at: string | null;
  created_at: string;
}

export interface PublicAlias {
  id: number;
  address: string;
  note: string;
  enabled: boolean;
  auto: boolean;
  forwarded: number;
  blocked: number;
  replied: number;
  last_at: string | null;
  created_at: string | null;
}

export interface ContactRow {
  id: number;
  alias_id: number;
  email: string;
  name: string;
  token: string;
  created_at: string;
}

export interface MessageRow {
  id: number;
  alias_id: number | null;
  direction: string;
  peer: string;
  subject: string;
  code: string | null;
  pixels: number;
  detail: string;
  created_at: string;
  alias?: string | null;
}

export interface LatestCodeRow {
  code: string;
  peer: string;
  subject: string;
  created_at: string;
  alias: string;
}

export interface StoreStats {
  aliases: number;
  enabled: number;
  forwarded: number;
  blocked: number;
  replied: number;
}
