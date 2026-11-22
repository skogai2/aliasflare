import type {
  EmailAttachmentInput,
  Env,
  OutboundMode,
  SendEmailPayload,
} from "./types.ts";
import { isUnset } from "./util.ts";

export interface OutboundMessage {
  to: string;
  from: string;
  fromName?: string;
  replyTo?: string;
  subject?: string;
  text?: string;
  html?: string;
  attachments?: EmailAttachmentInput[];
  headers?: Record<string, string>;
}

export interface SendResult {
  id: string | null;
  via: "cloudflare" | "resend";
}

export interface RawAttachmentLike {
  content?: ArrayBuffer | ArrayBufferView | string;
  filename?: string;
  mimeType?: string;
  disposition?: string;
  contentId?: string;
}

function toBase64(content: ArrayBuffer | ArrayBufferView | string): string {
  if (typeof content === "string") return content;
  const bytes =
    content instanceof ArrayBuffer
      ? new Uint8Array(content)
      : new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function mapAttachments(
  list: RawAttachmentLike[] = [],
  maxBytes = 20 * 1024 * 1024,
): EmailAttachmentInput[] {
  const out: EmailAttachmentInput[] = [];
  let total = 0;
  for (const attachment of list) {
    if (!attachment?.content) continue;
    const size =
      typeof attachment.content === "string"
        ? attachment.content.length
        : attachment.content.byteLength;
    if (total + size > maxBytes || out.length >= 30) break;
    total += size;

    const inline = attachment.disposition === "inline" && Boolean(attachment.contentId);
    out.push({
      content: toBase64(attachment.content),
      filename: String(attachment.filename || "attachment")
        .replace(/[\r\n/\\]/g, "_")
        .slice(0, 150),
      type: /^[\w.+-]+\/[\w.+-]+$/.test(attachment.mimeType || "")
        ? attachment.mimeType!
        : "application/octet-stream",
      disposition: inline ? "inline" : "attachment",
      ...(inline && attachment.contentId
        ? { contentId: String(attachment.contentId).replace(/[<>\s]/g, "") }
        : {}),
    });
  }
  return out;
}

export async function sendViaBinding(
  env: Pick<Env, "EMAIL">,
  msg: OutboundMessage,
): Promise<SendResult> {
  if (!env.EMAIL?.send) {
    throw new Error("send_email binding `EMAIL` is not configured");
  }
  const payload: SendEmailPayload = {
    to: msg.to,
    from: msg.fromName ? { email: msg.from, name: msg.fromName } : msg.from,
    subject: msg.subject || "(no subject)",
    ...(msg.text ? { text: msg.text } : {}),
    ...(msg.html ? { html: msg.html } : {}),
    ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
    ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
    ...(msg.headers ? { headers: msg.headers } : {}),
  };
  const result = await env.EMAIL.send(payload);
  return { id: result?.messageId || null, via: "cloudflare" };
}

export async function sendViaResend(
  env: Pick<Env, "RESEND_API_KEY">,
  msg: OutboundMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<SendResult> {
  const from = msg.fromName ? `"${msg.fromName.replace(/"/g, "")}" <${msg.from}>` : msg.from;
  const body = {
    from,
    to: [msg.to],
    subject: msg.subject || "(no subject)",
    ...(msg.text ? { text: msg.text } : {}),
    ...(msg.html ? { html: msg.html } : {}),
    ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
    ...(msg.headers ? { headers: msg.headers } : {}),
    ...(msg.attachments?.length
      ? {
          attachments: msg.attachments.map((attachment) => ({
            filename: attachment.filename,
            content: attachment.content,
            content_type: attachment.type,
            ...(attachment.contentId ? { content_id: attachment.contentId } : {}),
          })),
        }
      : {}),
  };

  const res = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    message?: string;
    name?: string;
  };
  if (!res.ok) {
    throw new Error(`Resend ${res.status}: ${data.message || data.name || "send failed"}`);
  }
  return { id: data.id || null, via: "resend" };
}

export function sendExternal(
  env: Pick<Env, "EMAIL" | "RESEND_API_KEY">,
  msg: OutboundMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<SendResult> {
  if (!isUnset(env.RESEND_API_KEY)) {
    return sendViaResend(env, msg, fetchImpl);
  }
  return sendViaBinding(env, msg);
}

export function outboundMode(env: Pick<Env, "EMAIL" | "RESEND_API_KEY">): OutboundMode {
  if (!isUnset(env.RESEND_API_KEY)) return "resend";
  if (env.EMAIL?.send) return "cloudflare";
  return "none";
}
