import PostalMime from "postal-mime";
import { Store } from "./db.ts";
import {
  mapAttachments,
  sendExternal,
  sendViaBinding,
  type OutboundMessage,
  type RawAttachmentLike,
  type SendResult,
} from "./send.ts";
import type { Env } from "./types.ts";
import {
  cleanReplySubject,
  displayName,
  escapeHtml,
  extractCode,
  flag,
  forwardMode,
  isValidLocal,
  parseDomains,
  replaceAllCI,
  REPLY_PREFIX,
  splitAddress,
  stripTrackers,
} from "./util.ts";

const MAX_RAW = 25 * 1024 * 1024;
const ALIAS_HEADER = "X-Skogmail-Alias";

export interface EmailDeps {
  store?: Store;
  sendViaBinding?: (env: Pick<Env, "EMAIL">, msg: OutboundMessage) => Promise<SendResult>;
  sendExternal?: (
    env: Pick<Env, "EMAIL" | "RESEND_API_KEY">,
    msg: OutboundMessage,
  ) => Promise<SendResult>;
}

export interface EmailOutcome {
  action: string;
  reason?: string;
  code?: string | null;
  replyTo?: string;
  pixels?: number;
  via?: string;
  error?: string;
}

interface ParsedEmail {
  from?: { address?: string; name?: string };
  subject?: string;
  text?: string;
  html?: string;
  inReplyTo?: string;
  references?: string;
  otp?: { code?: string };
  attachments?: RawAttachmentLike[];
}

export async function handleEmail(
  message: ForwardableEmailMessage,
  env: Env,
  _ctx?: ExecutionContext,
  deps: EmailDeps = {},
): Promise<EmailOutcome> {
  const store = deps.store ?? (await new Store(env.DB).init());
  const dest = String(env.DESTINATION || "").trim().toLowerCase();
  const domains = parseDomains(env);
  const to = splitAddress(message.to);
  if (!dest || !to) {
    message.setReject("Mailbox not configured");
    return { action: "reject", reason: "not-configured" };
  }
  if (domains.length > 0 && !domains.includes(to.domain)) {
    message.setReject("Unknown domain");
    return { action: "reject", reason: "domain" };
  }

  if (to.local.startsWith(REPLY_PREFIX)) {
    return handleReply(message, env, store, to, dest, deps);
  }
  return handleIncoming(message, env, store, to, dest, deps);
}

async function parseRawEmail(message: ForwardableEmailMessage): Promise<ParsedEmail> {
  if (message.rawSize && message.rawSize > MAX_RAW) {
    throw new Error("message too large");
  }
  const parsed = await PostalMime.parse(message.raw, { attachmentEncoding: "arraybuffer" });
  return parsed as unknown as ParsedEmail;
}

async function handleIncoming(
  message: ForwardableEmailMessage,
  env: Env,
  store: Store,
  to: { local: string; domain: string },
  dest: string,
  deps: EmailDeps,
): Promise<EmailOutcome> {
  const address = `${to.local}@${to.domain}`;
  let alias = await store.getAlias(address);

  if (!alias) {
    if (!flag(env.AUTO_CREATE, true) || !isValidLocal(to.local)) {
      message.setReject("Address does not exist");
      return { action: "reject", reason: "unknown" };
    }
    try {
      alias = await store.createAlias(address, "", 1);
    } catch {
      alias = await store.getAlias(address);
    }
  }

  const envelopeFrom = String(message.from || "").toLowerCase();
  if (!alias || !alias.enabled) {
    if (alias) {
      await store.bump(alias.id, "blocked");
      await store.log({
        alias_id: alias.id,
        direction: "blocked",
        peer: envelopeFrom,
        subject: message.headers?.get?.("subject") || "",
      });
    }
    message.setReject("Address does not exist");
    return { action: "reject", reason: alias ? "disabled" : "unknown" };
  }

  let email: ParsedEmail;
  try {
    email = await parseRawEmail(message);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await message.forward(dest);
    await store.bump(alias.id, "forwarded");
    await store.log({
      alias_id: alias.id,
      direction: "in",
      peer: envelopeFrom,
      detail: `raw forward: ${errMsg}`,
    });
    return { action: "forward-raw" };
  }

  const sender = (email.from?.address || envelopeFrom || "").toLowerCase();
  const senderName = email.from?.name || "";
  const subject = email.subject || "";
  const code = extractCode(subject, email.text || "") || email.otp?.code || null;

  if (forwardMode(env) === "passthrough") {
    await message.forward(dest, new Headers({ [ALIAS_HEADER]: address }));
    await store.bump(alias.id, "forwarded");
    await store.log({ alias_id: alias.id, direction: "in", peer: sender, subject, code });
    return { action: "forward", code };
  }

  const contact = await store.contactFor(alias.id, sender, senderName);
  const replyTo = `${REPLY_PREFIX}${contact.token}@${to.domain}`;
  const { html, removed } = flag(env.BLOCK_TRACKERS, true)
    ? stripTrackers(email.html)
    : { html: email.html ?? "", removed: 0 };

  const banner = flag(env.BANNER, true);
  const noteText = `→ ${address}${alias.note ? ` (${alias.note})` : ""} · from ${sender}${removed ? ` · ${removed} tracker(s) blocked` : ""}`;
  const text = banner ? `${noteText}\n\n${email.text || ""}` : email.text || "";
  const htmlOut = html
    ? banner
      ? `<div style="font:12px/1.4 -apple-system,Segoe UI,sans-serif;color:#666;border-bottom:1px solid #eee;padding:4px 0 6px;margin-bottom:10px">${escapeHtml(noteText)}</div>${html}`
      : html
    : undefined;
  const subj = code && flag(env.CODE_IN_SUBJECT, true) ? `[${code}] ${subject}` : subject;

  try {
    const senderFn = deps.sendViaBinding ?? sendViaBinding;
    await senderFn(env, {
      to: dest,
      from: address,
      fromName: displayName(senderName, sender),
      replyTo,
      subject: subj,
      text,
      html: htmlOut,
      attachments: mapAttachments(email.attachments),
      headers: { [ALIAS_HEADER]: address },
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await message.forward(dest, new Headers({ [ALIAS_HEADER]: address }));
    await store.bump(alias.id, "forwarded");
    await store.log({
      alias_id: alias.id,
      direction: "in",
      peer: sender,
      subject,
      code,
      pixels: removed,
      detail: `fallback forward: ${errMsg}`,
    });
    return { action: "forward-fallback", code, error: errMsg };
  }

  await store.bump(alias.id, "forwarded");
  await store.log({
    alias_id: alias.id,
    direction: "in",
    peer: sender,
    subject,
    code,
    pixels: removed,
  });
  return { action: "rewrite", code, replyTo, pixels: removed };
}

function authFailed(message: ForwardableEmailMessage): boolean {
  const headers = message.headers;
  if (!headers?.get) return false;
  const ar = [headers.get("authentication-results"), headers.get("arc-authentication-results")]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (!ar) return false;
  if (/dmarc=fail/.test(ar)) return true;
  return /spf=(fail|softfail)/.test(ar) && !/dkim=pass/.test(ar);
}

async function handleReply(
  message: ForwardableEmailMessage,
  env: Env,
  store: Store,
  to: { local: string; domain: string },
  dest: string,
  deps: EmailDeps,
): Promise<EmailOutcome> {
  const token = to.local.slice(REPLY_PREFIX.length);
  const contact = token ? await store.contactByToken(token) : null;
  if (!contact) {
    message.setReject("Address does not exist");
    return { action: "reject", reason: "bad-token" };
  }

  const from = String(message.from || "").toLowerCase();
  if (from !== dest || authFailed(message)) {
    message.setReject("Address does not exist");
    return { action: "reject", reason: "not-owner" };
  }

  const alias = await store.getAliasById(contact.alias_id);
  if (!alias || !alias.enabled) {
    message.setReject("Alias disabled");
    return { action: "reject", reason: "alias-disabled" };
  }

  const email = await parseRawEmail(message);
  const hide = (s: string | undefined): string | undefined =>
    s ? replaceAllCI(s, dest, alias.address) : s;

  const headers: Record<string, string> = {
    ...(email.inReplyTo ? { "In-Reply-To": email.inReplyTo } : {}),
    ...(email.references ? { References: String(email.references).slice(0, 2000) } : {}),
  };
  const msg: OutboundMessage = {
    to: contact.email,
    from: alias.address,
    subject: cleanReplySubject(email.subject),
    text: hide(email.text),
    html: hide(email.html),
    attachments: mapAttachments(email.attachments),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };

  try {
    const senderFn = deps.sendExternal ?? sendExternal;
    const result = await senderFn(env, msg);
    await store.bump(alias.id, "replied");
    await store.log({
      alias_id: alias.id,
      direction: "out",
      peer: contact.email,
      subject: msg.subject,
      detail: result.via,
    });
    return { action: "reply", via: result.via };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await store.log({
      alias_id: alias.id,
      direction: "error",
      peer: contact.email,
      subject: msg.subject,
      detail: errMsg,
    });
    message.setReject(`Reply not sent: ${errMsg}`.slice(0, 200));
    return { action: "reject", reason: "send-failed", error: errMsg };
  }
}
