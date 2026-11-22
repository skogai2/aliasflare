import { handleApi } from "./api.ts";
import { verifyAccessJwt } from "./auth.ts";
import { Store } from "./db.ts";
import { handleEmail } from "./email.ts";
import { handleMcpRequest, SERVER_INFO } from "./mcp.ts";
import type { Env } from "./types.ts";
import { errorResponse, jsonResponse, SECURITY_HEADERS } from "./util.ts";

export { extractCode, stripTrackers } from "./util.ts";
export { verifyAccessJwt } from "./auth.ts";
export { Store } from "./db.ts";
export { handleEmail } from "./email.ts";

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Cf-Access-Jwt-Assertion, Mcp-Session-Id",
    ...SECURITY_HEADERS,
  };
}

export default {
  async fetch(request: Request, env: Env, _ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    if (path === "/health" && request.method === "GET") {
      return jsonResponse({ ok: true, service: SERVER_INFO.name, version: SERVER_INFO.version });
    }

    try {
      const identity = await verifyAccessJwt(request, env);

      if (path === "/" && request.method === "GET") {
        return jsonResponse({
          service: SERVER_INFO.name,
          version: SERVER_INFO.version,
          status: "ok",
          auth: {
            mode: identity.mode,
            email: identity.email,
            sub: identity.sub,
          },
          endpoints: {
            health: "/health",
            api: "/api",
            mcp: "/mcp",
          },
        });
      }

      if (path === "/mcp" || path.startsWith("/api/")) {
        const store = await new Store(env.DB).init();
        if (path === "/mcp") {
          return await handleMcpRequest(request, store, env);
        }
        return await handleApi(request, env, url, store, identity);
      }

      return jsonResponse({ error: "not found" }, 404);
    } catch (err) {
      return errorResponse(err);
    }
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx?: ExecutionContext): Promise<void> {
    await handleEmail(message, env, ctx);
  },
};
