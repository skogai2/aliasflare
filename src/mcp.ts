import type { Store } from "./db.ts";
import { createAlias, findAlias, publicAlias, sendFromAlias, setEnabled } from "./service.ts";
import type { Env } from "./types.ts";
import { jsonResponse } from "./util.ts";

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const SERVER_INFO = {
  name: "skogmail",
  title: "skogmail email aliases",
  version: "0.1.0",
};

export const TOOLS = [
  {
    name: "create_alias",
    title: "Create email alias",
    description:
      "Create a new forwarding email alias on the user's own domain, e.g. for signing up to a website without revealing the real address. " +
      'Pass `note` (the site or purpose, e.g. "github") to get a readable address like github.k3f9@domain; omit it for a random one.',
    inputSchema: {
      type: "object",
      properties: {
        note: {
          type: "string",
          description: "What the alias is for, e.g. the website name. Used as the address prefix.",
        },
        local: {
          type: "string",
          description: "Exact part before @ (a-z, 0-9, . _ - +). Optional; random if omitted.",
        },
        domain: {
          type: "string",
          description: "Which configured domain to use. Optional; defaults to the first one.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "list_aliases",
    title: "List email aliases",
    description: "List configured email aliases matching an optional search query.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional filter by alias address or note." },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "set_alias_enabled",
    title: "Enable or disable email alias",
    description: "Pause or resume forwarding for an email alias by address or numeric id.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Alias address or id." },
        enabled: { type: "boolean", description: "true to enable, false to pause/disable." },
      },
      required: ["alias", "enabled"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_latest_code",
    title: "Get latest verification code",
    description: "Fetch the most recently extracted 4-8 digit OTP or verification code from incoming mail.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Optional alias address to filter by." },
        since_minutes: { type: "integer", minimum: 1, maximum: 1440, default: 15 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "recent_messages",
    title: "List recent alias messages",
    description: "Inspect recent forwarded, blocked, or outbound messages logged for aliases.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Alias address or id." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "send_from_alias",
    title: "Send email from alias",
    description:
      "Send a plain-text email to someone FROM one of the user's aliases, so the real address stays hidden. Requires RESEND_API_KEY or Cloudflare Email Sending. " +
      "This sends real mail: only call it when the user asked to send this exact message.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Alias address to send from." },
        to: { type: "string", description: "Recipient email address." },
        subject: { type: "string" },
        text: { type: "string", description: "Plain-text body." },
      },
      required: ["alias", "to", "subject", "text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const rpcError = (id: string | number | null | undefined, code: number, message: string) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});

const rpcOk = (id: string | number | null | undefined, result: unknown) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  result,
});

const textContent = (obj: unknown, isError = false) => ({
  content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }],
  isError,
});

async function callTool(
  name: string,
  args: Record<string, unknown>,
  store: Store,
  env: Env,
  fetchImpl: typeof fetch,
) {
  switch (name) {
    case "create_alias":
      return createAlias(store, env, {
        note: typeof args.note === "string" ? args.note : undefined,
        local: typeof args.local === "string" ? args.local : undefined,
        domain: typeof args.domain === "string" ? args.domain : undefined,
      });
    case "list_aliases":
      return (
        await store.listAliases({
          q: typeof args.query === "string" ? args.query : "",
          limit: typeof args.limit === "number" ? args.limit : 50,
        })
      ).map(publicAlias);
    case "set_alias_enabled":
      return setEnabled(store, String(args.alias ?? ""), Boolean(args.enabled));
    case "get_latest_code": {
      const row = await store.latestCode({
        address: typeof args.alias === "string" ? args.alias : undefined,
        sinceMinutes: typeof args.since_minutes === "number" ? args.since_minutes : 15,
      });
      return row
        ? {
            code: row.code,
            alias: row.alias,
            from: row.peer,
            subject: row.subject,
            received_at: `${row.created_at}Z`,
          }
        : { code: null, note: "No code received yet in this window." };
    }
    case "recent_messages": {
      const aliasId = args.alias ? (await findAlias(store, String(args.alias))).id : undefined;
      return (
        await store.listMessages({
          alias_id: aliasId,
          limit: typeof args.limit === "number" ? args.limit : 20,
        })
      ).map((m) => ({
        at: `${m.created_at}Z`,
        alias: m.alias,
        direction: m.direction,
        peer: m.peer,
        subject: m.subject,
        code: m.code,
      }));
    }
    case "send_from_alias":
      return sendFromAlias(
        store,
        env,
        {
          alias: String(args.alias ?? ""),
          to: String(args.to ?? ""),
          subject: String(args.subject ?? ""),
          text: typeof args.text === "string" ? args.text : undefined,
        },
        fetchImpl,
      );
    default:
      return undefined;
  }
}

export async function handleRpc(
  msg: JsonRpcRequest,
  store: Store,
  env: Env,
  fetchImpl: typeof fetch = fetch,
) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id, -32600, "Invalid Request");
  }

  const { id, method, params = {} } = msg;
  const isNotification = id === undefined;

  switch (method) {
    case "initialize": {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = PROTOCOL_VERSIONS.includes(
        requested as (typeof PROTOCOL_VERSIONS)[number],
      )
        ? requested
        : PROTOCOL_VERSIONS[0];
      return rpcOk(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "skogmail manages private email aliases on Cloudflare. Typical flow for sign-up verification: create_alias(note=<site>) -> use the address -> get_latest_code(alias=<address>).",
      });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return rpcOk(id, {});
    case "tools/list":
      return rpcOk(id, { tools: TOOLS });
    case "tools/call": {
      const toolName = typeof params.name === "string" ? params.name : "";
      if (!TOOLS.some((t) => t.name === toolName)) {
        return rpcError(id, -32602, `Unknown tool: ${toolName}`);
      }
      const args =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const result = await callTool(toolName, args, store, env, fetchImpl);
        return isNotification ? null : rpcOk(id, textContent(result));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return isNotification ? null : rpcOk(id, textContent(message, true));
      }
    }
    default:
      return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export async function handleMcpRequest(request: Request, store: Store, env: Env): Promise<Response> {
  if (request.method === "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }
  if (request.method === "DELETE") {
    return new Response(null, { status: 204 });
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST, DELETE" } });
  }

  let body: JsonRpcRequest | JsonRpcRequest[];
  try {
    body = (await request.json()) as JsonRpcRequest | JsonRpcRequest[];
  } catch {
    return jsonResponse(rpcError(null, -32700, "Parse error"), 400);
  }

  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((item) => handleRpc(item, store, env)))).filter(
      Boolean,
    );
    return out.length > 0 ? jsonResponse(out) : new Response(null, { status: 202 });
  }

  const response = await handleRpc(body, store, env);
  return response ? jsonResponse(response) : new Response(null, { status: 202 });
}
