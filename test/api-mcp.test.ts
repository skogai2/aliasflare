import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { clearJwksCache } from "../src/auth.ts";
import { Store } from "../src/db.ts";
import { handleEmail } from "../src/email.ts";
import worker from "../src/index.ts";
import { baseEnv, createRsaTestKey, fakeMessage, signAccessJwt } from "./helpers.ts";

describe("HTTP API and MCP endpoints", () => {
  beforeEach(() => {
    clearJwksCache();
  });

  it("keeps /health open and enforces Access JWT on /, /api/*, and /mcp when configured", async () => {
    const { env } = baseEnv({ ACCESS_MODE: "enforce", ACCESS_AUD: "aud-123" });

    const health = await worker.fetch(new Request("https://mail.skogai.se/health"), env);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { ok: boolean; service: string };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.service, "skogmail");

    for (const url of [
      "https://mail.skogai.se/",
      "https://mail.skogai.se/api/config",
      "https://mail.skogai.se/mcp",
    ]) {
      const res = await worker.fetch(new Request(url), env);
      assert.equal(res.status, 401);
    }

    const { env: misconfigured } = baseEnv({ ACCESS_MODE: "enforce", ACCESS_AUD: "" });
    const failClosed = await worker.fetch(new Request("https://mail.skogai.se/api/config"), misconfigured);
    assert.equal(failClosed.status, 500);
  });

  it("returns headless JSON on / and supports CRUD, code, messages, and send via /api/*", async () => {
    const { env, recorder } = baseEnv({ ACCESS_MODE: "none" });

    const root = await worker.fetch(new Request("https://mail.skogai.se/"), env);
    assert.equal(root.status, 200);
    assert.match(root.headers.get("Content-Type") ?? "", /application\/json/);
    const rootJson = (await root.json()) as { service: string; endpoints: Record<string, string> };
    assert.equal(rootJson.service, "skogmail");
    assert.equal(rootJson.endpoints.mcp, "/mcp");

    const apiHealth = await worker.fetch(new Request("https://mail.skogai.se/api/health"), env);
    assert.equal(apiHealth.status, 200);

    const createRes = await worker.fetch(
      new Request("https://mail.skogai.se/api/aliases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ local: "github", domain: "skogai.se", note: "GitHub" }),
      }),
      env,
    );
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { alias: { id: number; address: string } };
    assert.equal(created.alias.address, "github@skogai.se");

    const dupRes = await worker.fetch(
      new Request("https://mail.skogai.se/api/aliases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: "github@skogai.se" }),
      }),
      env,
    );
    assert.equal(dupRes.status, 409);

    const inbound = fakeMessage({
      from: "noreply@github.com",
      to: "github@skogai.se",
      subject: "GitHub launch code",
      text: "Your verification code is 654321",
    });
    await handleEmail(inbound.message, env);

    const codeRes = await worker.fetch(
      new Request("https://mail.skogai.se/api/code?alias=github@skogai.se"),
      env,
    );
    assert.equal(codeRes.status, 200);
    const codeBody = (await codeRes.json()) as { code: string | null };
    assert.equal(codeBody.code, "654321");

    const msgsRes = await worker.fetch(
      new Request("https://mail.skogai.se/api/messages?alias=github@skogai.se"),
      env,
    );
    const msgsBody = (await msgsRes.json()) as { messages: Array<{ code: string | null }> };
    assert.equal(msgsBody.messages.length, 1);
    assert.equal(msgsBody.messages[0]?.code, "654321");

    const sendRes = await worker.fetch(
      new Request("https://mail.skogai.se/api/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          alias: "github@skogai.se",
          to: "support@github.com",
          subject: "Hello",
          text: "Hi from alias",
        }),
      }),
      env,
    );
    assert.equal(sendRes.status, 200);
    assert.equal(recorder.sent.at(-1)?.from, "github@skogai.se");

    const patchRes = await worker.fetch(
      new Request(`https://mail.skogai.se/api/aliases/${created.alias.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }),
      env,
    );
    assert.equal(((await patchRes.json()) as { alias: { enabled: boolean } }).alias.enabled, false);

    const delRes = await worker.fetch(
      new Request(`https://mail.skogai.se/api/aliases/${created.alias.id}`, { method: "DELETE" }),
      env,
    );
    assert.equal(delRes.status, 200);
  });

  it("handles Streamable HTTP MCP initialization, tool listing, and tool execution with Access JWT", async () => {
    const key = await createRsaTestKey("kid-mcp");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target === "https://skogai.cloudflareaccess.com/cdn-cgi/access/certs") {
        return new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      const { env } = baseEnv({
        ACCESS_MODE: "enforce",
        ACCESS_TEAM_DOMAIN: "skogai.cloudflareaccess.com",
        ACCESS_AUD: "aud-mcp",
      });
      await new Store(env.DB).init();

      const jwt = await signAccessJwt({
        key,
        email: "agent@skogai.se",
        aud: ["aud-mcp"],
      });

      const headers = {
        "Content-Type": "application/json",
        "Cf-Access-Jwt-Assertion": jwt,
      };

      const initRes = await worker.fetch(
        new Request("https://mail.skogai.se/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18" },
          }),
        }),
        env,
      );
      assert.equal(initRes.status, 200);
      const initJson = (await initRes.json()) as {
        result: { protocolVersion: string; serverInfo: { name: string } };
      };
      assert.equal(initJson.result.protocolVersion, "2025-06-18");
      assert.equal(initJson.result.serverInfo.name, "skogmail");

      const notifRes = await worker.fetch(
        new Request("https://mail.skogai.se/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        }),
        env,
      );
      assert.equal(notifRes.status, 202);

      const listToolsRes = await worker.fetch(
        new Request("https://mail.skogai.se/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        }),
        env,
      );
      const toolsJson = (await listToolsRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      assert.deepEqual(
        toolsJson.result.tools.map((t) => t.name),
        [
          "create_alias",
          "list_aliases",
          "set_alias_enabled",
          "get_latest_code",
          "recent_messages",
          "send_from_alias",
        ],
      );

      const callRes = await worker.fetch(
        new Request("https://mail.skogai.se/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "create_alias",
              arguments: { note: "Linear", local: "linear.test", domain: "skogai.se" },
            },
          }),
        }),
        env,
      );
      const callJson = (await callRes.json()) as {
        result: { content: Array<{ text: string }>; isError: boolean };
      };
      assert.equal(callJson.result.isError, false);
      assert.match(callJson.result.content[0]!.text, /linear\.test@skogai\.se/);

      const badMethod = await worker.fetch(
        new Request("https://mail.skogai.se/mcp", { method: "GET", headers }),
        env,
      );
      assert.equal(badMethod.status, 405);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
