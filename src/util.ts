import type { Env, ForwardMode } from "./types.ts";

export const REPLY_PREFIX = "reply+";

export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export function isUnset(value: unknown): boolean {
  const s = String(value ?? "").trim();
  return !s || s === "none";
}

export function parseDomains(env: Pick<Env, "DOMAIN">): string[] {
  return String(env.DOMAIN ?? "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((domain) => Boolean(domain) && domain !== "none");
}

export function defaultDomain(env: Pick<Env, "DOMAIN">): string {
  return parseDomains(env)[0] ?? "";
}

export function flag(value: string | undefined, defaultValue = true): boolean {
  if (value === undefined || value === null || value === "") return defaultValue;
  return !["false", "0", "no", "off"].includes(String(value).trim().toLowerCase());
}

export function forwardMode(env: Pick<Env, "FORWARD_MODE">): ForwardMode {
  const raw = String(env.FORWARD_MODE ?? "").trim().toLowerCase();
  if (raw === "forward" || raw === "passthrough") return "passthrough";
  return "rewrite";
}

export function splitAddress(address: unknown): { local: string; domain: string } | null {
  const clean = String(address ?? "").trim().toLowerCase();
  const atIndex = clean.indexOf("@");
  if (atIndex <= 0 || atIndex !== clean.lastIndexOf("@")) return null;
  const local = clean.slice(0, atIndex);
  const domain = clean.slice(atIndex + 1);
  if (!local || !domain || !domain.includes(".")) return null;
  return { local, domain };
}

export function isValidLocal(local: string): boolean {
  if (!local || local.length > 64) return false;
  if (local.startsWith(REPLY_PREFIX)) return false;
  if (local.includes("..")) return false;
  if (local.length === 1) return /^[a-z0-9]$/.test(local);
  return /^[a-z0-9][a-z0-9._+-]{0,62}[a-z0-9]$/.test(local);
}

const ALPHANUM = "abcdefghijklmnopqrstuvwxyz0123456789";

export function randomString(length = 8): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) {
    out += ALPHANUM[byte % ALPHANUM.length];
  }
  return out;
}

export function makeLocal(note = ""): string {
  const slug = String(note)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 18)
    .replace(/-+$/, "");
  const suffix = randomString(4);
  if (slug && !slug.startsWith("reply")) {
    return `${slug}.${suffix}`;
  }
  return randomString(8);
}

export function extractReplyToken(address: string): string | null {
  const clean = address.trim().toLowerCase();
  const atIndex = clean.indexOf("@");
  const local = atIndex === -1 ? clean : clean.slice(0, atIndex);
  if (!local.startsWith(REPLY_PREFIX)) return null;
  const token = local.slice(REPLY_PREFIX.length);
  return /^[a-z0-9]+$/.test(token) ? token : null;
}

export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\0]+/g, " ").trim();
}

export function displayName(senderName: string, senderEmail: string): string {
  const cleanName = sanitizeHeaderValue(senderName).replace(/["<>]/g, "");
  if (cleanName) return `${cleanName} (${senderEmail})`;
  return senderEmail;
}

export function cleanReplySubject(subject: string | undefined): string {
  const s = String(subject ?? "").trim();
  if (!s) return "(no subject)";
  return s.replace(/^(\s*re:\s*)?\[\d{4,8}\]\s*/i, "$1");
}

export function replaceAllCI(haystack: string, needle: string, replacement: string): string {
  if (!haystack || !needle) return haystack;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return haystack.replace(new RegExp(escaped, "gi"), replacement);
}

export function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const OTP_KEYWORD_RE =
  /(?:verification|security|login|sign[- ]?in|auth(?:entication)?|confirm(?:ation)?|one[- ]?time|passcode|pin|otp|2fa|mfa|code)\D{0,40}?(?<![\w.:/-])(\d{4,8})(?![\w:/-]|\.\w)/i;
const REVERSE_OTP_RE =
  /(?<![\w.:/-])(\d{4,8})(?![\w:/-]|\.\w)\s+(?:is your|verification|security|login|one[- ]?time|passcode|otp|code)/i;
const STANDALONE_SIX_RE = /(?<![\w.:/-])(\d{6,8})(?![\w:/-]|\.\w)/;

export function extractCode(subject: string, text: string): string | null {
  for (const source of [subject, text]) {
    if (!source) continue;
    const match = source.match(OTP_KEYWORD_RE);
    if (match?.[1]) return match[1];
    const rev = source.match(REVERSE_OTP_RE);
    if (rev?.[1]) return rev[1];
  }
  for (const source of [subject, text]) {
    if (!source) continue;
    const six = source.match(STANDALONE_SIX_RE);
    if (six?.[1]) return six[1];
  }
  return null;
}

const IMG_TAG_RE = /<img\b([^>]*)>/gi;

function isTrackingPixel(attrs: string): boolean {
  const widthMatch = attrs.match(/\bwidth\s*=\s*["']?(\d+)(?:px)?["']?/i);
  const heightMatch = attrs.match(/\bheight\s*=\s*["']?(\d+)(?:px)?["']?/i);
  if (widthMatch && heightMatch) {
    const w = Number(widthMatch[1]);
    const h = Number(heightMatch[1]);
    if (w <= 1 && h <= 1) return true;
  }

  const styleMatch = attrs.match(/\bstyle\s*=\s*["']([^"']*)["']/i);
  if (styleMatch?.[1]) {
    const style = styleMatch[1].toLowerCase();
    if (/display\s*:\s*none/.test(style) || /visibility\s*:\s*hidden/.test(style)) {
      return true;
    }
    const wCss = style.match(/(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)\s*px/);
    const hCss = style.match(/(?:^|;)\s*height\s*:\s*(\d+(?:\.\d+)?)\s*px/);
    if (wCss && hCss && Number(wCss[1]) <= 1 && Number(hCss[1]) <= 1) {
      return true;
    }
  }

  if (
    /\/(?:open|track|pixel|beacon)\b|[?&](?:pixel|open|track)=/i.test(attrs) &&
    (!widthMatch || Number(widthMatch[1]) <= 3)
  ) {
    return true;
  }

  return false;
}

export function stripTrackers(html: string | undefined): { html: string; removed: number } {
  if (!html) return { html: html ?? "", removed: 0 };
  let removed = 0;
  const cleaned = html.replace(IMG_TAG_RE, (full, attrs: string) => {
    if (isTrackingPixel(attrs)) {
      removed += 1;
      return "";
    }
    return full;
  });
  return { html: cleaned, removed };
}

export function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

export function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    return jsonResponse({ error: err.message }, err.status);
  }
  const message = err instanceof Error ? err.message : "Internal Server Error";
  return jsonResponse({ error: message }, 500);
}
