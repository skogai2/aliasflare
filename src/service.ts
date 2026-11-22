import { Store } from "./db.ts";
import { outboundMode, sendExternal } from "./send.ts";
import type { AliasRow, Env, PublicAlias } from "./types.ts";
import { HttpError, isValidLocal, makeLocal, parseDomains, splitAddress } from "./util.ts";

export function publicAlias(alias: AliasRow | null): PublicAlias | null {
  if (!alias) return null;
  return {
    id: alias.id,
    address: alias.address,
    note: alias.note,
    enabled: Boolean(alias.enabled),
    auto: Boolean(alias.auto),
    forwarded: alias.forwarded,
    blocked: alias.blocked,
    replied: alias.replied,
    last_at: alias.last_at,
    created_at: alias.created_at,
  };
}

export interface CreateAliasInput {
  address?: string;
  local?: string;
  domain?: string;
  note?: string;
}

export async function createAlias(
  store: Store,
  env: Pick<Env, "DOMAIN">,
  input: CreateAliasInput = {},
): Promise<PublicAlias | null> {
  const domains = parseDomains(env);
  if (domains.length === 0) {
    throw new HttpError(400, "DOMAIN is not configured");
  }

  let local: string;
  let domain: string;
  if (input.address) {
    const parsed = splitAddress(input.address);
    if (!parsed) throw new HttpError(400, "invalid address");
    local = parsed.local;
    domain = parsed.domain;
  } else {
    domain = (input.domain || domains[0]!).toLowerCase();
    local = input.local ? String(input.local).toLowerCase() : makeLocal(input.note || "");
  }

  if (!domains.includes(domain)) {
    throw new HttpError(400, `domain must be one of: ${domains.join(", ")}`);
  }
  if (!isValidLocal(local)) {
    throw new HttpError(400, "invalid alias name (a-z, 0-9, . _ - +)");
  }

  const full = `${local}@${domain}`;
  if (await store.getAlias(full)) {
    throw new HttpError(409, "alias already exists");
  }
  return publicAlias(await store.createAlias(full, input.note || "", 0));
}

export async function findAlias(store: Store, idOrAddress: number | string): Promise<AliasRow> {
  const raw = String(idOrAddress ?? "").trim();
  const alias = /^\d+$/.test(raw) ? await store.getAliasById(raw) : await store.getAlias(raw);
  if (!alias) throw new HttpError(404, "alias not found");
  return alias;
}

export async function setEnabled(
  store: Store,
  idOrAddress: number | string,
  enabled: boolean,
): Promise<PublicAlias | null> {
  const alias = await findAlias(store, idOrAddress);
  return publicAlias(await store.updateAlias(alias.id, { enabled: Boolean(enabled) }));
}

export interface SendFromAliasInput {
  alias: string | number;
  to: string;
  subject: string;
  text?: string;
  html?: string;
}

export async function sendFromAlias(
  store: Store,
  env: Pick<Env, "EMAIL" | "RESEND_API_KEY">,
  input: SendFromAliasInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; via: string; id: string | null; reverse: string }> {
  const alias = await findAlias(store, input.alias);
  if (!alias.enabled) throw new HttpError(400, "alias is disabled");

  const rcpt = splitAddress(input.to);
  if (!rcpt) throw new HttpError(400, "invalid recipient");

  if (outboundMode(env) === "none") {
    throw new HttpError(
      400,
      "No outbound transport: set RESEND_API_KEY or enable Cloudflare Email Sending",
    );
  }
  if (!input.subject || !(input.text || input.html)) {
    throw new HttpError(400, "subject and text are required");
  }

  const recipient = `${rcpt.local}@${rcpt.domain}`;
  const contact = await store.contactFor(alias.id, recipient);
  try {
    const result = await sendExternal(
      env,
      {
        to: recipient,
        from: alias.address,
        subject: input.subject,
        text: input.text,
        html: input.html,
      },
      fetchImpl,
    );
    await store.bump(alias.id, "replied");
    await store.log({
      alias_id: alias.id,
      direction: "out",
      peer: recipient,
      subject: input.subject,
      detail: result.via,
    });
    return { ok: true, via: result.via, id: result.id, reverse: contact.token };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await store.log({
      alias_id: alias.id,
      direction: "error",
      peer: recipient,
      subject: input.subject,
      detail: errMsg,
    });
    throw new HttpError(502, errMsg);
  }
}
