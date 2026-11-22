import type { Store } from "./db.ts";
import { SERVER_INFO } from "./mcp.ts";
import { outboundMode } from "./send.ts";
import { createAlias, findAlias, publicAlias, sendFromAlias } from "./service.ts";
import type { AccessIdentity, Env } from "./types.ts";
import { flag, forwardMode, HttpError, isUnset, jsonResponse, parseDomains } from "./util.ts";

async function readJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  if (Number(request.headers.get("content-length") || 0) > 1_000_000) {
    throw new HttpError(413, "body too large");
  }
  try {
    return (await request.json()) as T;
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

async function buildConfigPayload(env: Env, store: Store, identity: AccessIdentity) {
  return {
    service: SERVER_INFO.name,
    version: SERVER_INFO.version,
    domains: parseDomains(env),
    destination: !isUnset(env.DESTINATION),
    outbound: outboundMode(env),
    forward_mode: forwardMode(env),
    auto_create: flag(env.AUTO_CREATE, true),
    block_trackers: flag(env.BLOCK_TRACKERS, true),
    code_in_subject: flag(env.CODE_IN_SUBJECT, true),
    banner: flag(env.BANNER, true),
    access_mode: env.ACCESS_MODE === "none" ? "none" : "enforce",
    auth: {
      mode: identity.mode,
      email: identity.email,
      sub: identity.sub,
    },
    stats: await store.stats(),
  };
}

export async function handleApi(
  request: Request,
  env: Env,
  url: URL,
  store: Store,
  identity: AccessIdentity,
): Promise<Response> {
  const path = url.pathname;
  const aliasMatch = path.match(/^\/api\/aliases\/(\d+)$/);

  if (path === "/api/health" && request.method === "GET") {
    await store.ping();
    return jsonResponse({
      ok: true,
      ...(await buildConfigPayload(env, store, identity)),
    });
  }

  if (path === "/api/config" && request.method === "GET") {
    return jsonResponse(await buildConfigPayload(env, store, identity));
  }

  if (path === "/api/aliases" && request.method === "GET") {
    const aliases = await store.listAliases({
      q: url.searchParams.get("q") || "",
      limit: url.searchParams.get("limit") || 200,
    });
    return jsonResponse({ aliases: aliases.map(publicAlias) });
  }

  if (path === "/api/aliases" && request.method === "POST") {
    const body = await readJson<{
      address?: string;
      local?: string;
      domain?: string;
      note?: string;
    }>(request);
    return jsonResponse({ alias: await createAlias(store, env, body) }, 201);
  }

  if (aliasMatch && request.method === "PATCH") {
    const id = aliasMatch[1]!;
    const body = await readJson<{ enabled?: boolean; note?: string }>(request);
    await findAlias(store, id);
    return jsonResponse({
      alias: publicAlias(await store.updateAlias(id, { enabled: body.enabled, note: body.note })),
    });
  }

  if (aliasMatch && request.method === "DELETE") {
    const id = aliasMatch[1]!;
    await findAlias(store, id);
    await store.deleteAlias(id);
    return jsonResponse({ ok: true });
  }

  if (path === "/api/messages" && request.method === "GET") {
    let aliasId: number | string | null | undefined = url.searchParams.get("alias_id");
    const aliasParam = url.searchParams.get("alias");
    if (!aliasId && aliasParam) {
      const found = await findAlias(store, aliasParam);
      aliasId = found.id;
    }
    return jsonResponse({
      messages: await store.listMessages({
        alias_id: aliasId,
        limit: url.searchParams.get("limit") || 50,
      }),
    });
  }

  if (path === "/api/code" && request.method === "GET") {
    const row = await store.latestCode({
      address: url.searchParams.get("alias") || undefined,
      sinceMinutes: url.searchParams.get("since") || 15,
    });
    return jsonResponse({ code: row?.code || null, ...(row || {}) });
  }

  if (path === "/api/send" && request.method === "POST") {
    const body = await readJson<{
      alias: string | number;
      to: string;
      subject: string;
      text?: string;
      html?: string;
    }>(request);
    return jsonResponse(await sendFromAlias(store, env, body));
  }

  throw new HttpError(404, "not found");
}
