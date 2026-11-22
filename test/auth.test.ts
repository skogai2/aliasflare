import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { clearJwksCache, verifyAccessJwt } from "../src/auth.ts";
import { HttpError } from "../src/util.ts";
import { createRsaTestKey, signAccessJwt } from "./helpers.ts";

describe("Access JWT verification", () => {
  beforeEach(() => {
    clearJwksCache();
  });

  it("allows local bypass only when ACCESS_MODE=none", async () => {
    const id = await verifyAccessJwt(new Request("https://mail.skogai.se/api/config"), {
      ACCESS_MODE: "none",
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
    });
    assert.equal(id.authenticated, true);
    assert.equal(id.mode, "none");
    assert.equal(id.email, "dev@localhost");
  });

  it("fails closed when ACCESS_MODE=enforce and ACCESS_AUD is missing", async () => {
    await assert.rejects(
      () =>
        verifyAccessJwt(new Request("https://mail.skogai.se/api/config"), {
          ACCESS_MODE: "enforce",
          ACCESS_TEAM_DOMAIN: "skogai.cloudflareaccess.com",
          ACCESS_AUD: "",
        }),
      (err: unknown) => err instanceof HttpError && err.status === 500,
    );
  });

  it("rejects missing or malformed Cf-Access-Jwt-Assertion header", async () => {
    const env = {
      ACCESS_MODE: "enforce",
      ACCESS_TEAM_DOMAIN: "skogai.cloudflareaccess.com",
      ACCESS_AUD: "aud-tag-123",
    };

    await assert.rejects(
      () => verifyAccessJwt(new Request("https://mail.skogai.se/api/aliases"), env),
      (err: unknown) => err instanceof HttpError && err.status === 401,
    );

    await assert.rejects(
      () =>
        verifyAccessJwt(
          new Request("https://mail.skogai.se/api/aliases", {
            headers: { "Cf-Access-Jwt-Assertion": "not-a-jwt" },
          }),
          env,
        ),
      (err: unknown) => err instanceof HttpError && err.status === 401,
    );
  });

  it("verifies valid RS256 Access JWT and caches JWKS across requests", async () => {
    const key = await createRsaTestKey("kid-1");
    let fetchCalls = 0;
    const fetcher: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200 });
    };

    const jwt = await signAccessJwt({
      key,
      email: "skogix@skogai.se",
      sub: "user-sub-1",
      aud: ["aud-tag-123"],
    });

    const env = {
      ACCESS_MODE: "enforce",
      ACCESS_TEAM_DOMAIN: "https://skogai.cloudflareaccess.com/",
      ACCESS_AUD: "aud-tag-123",
    };

    const req = new Request("https://mail.skogai.se/api/aliases", {
      headers: { "Cf-Access-Jwt-Assertion": jwt },
    });

    const first = await verifyAccessJwt(req, env, { fetcher });
    const second = await verifyAccessJwt(req, env, { fetcher });
    assert.equal(first.email, "skogix@skogai.se");
    assert.equal(first.sub, "user-sub-1");
    assert.equal(second.email, "skogix@skogai.se");
    assert.equal(fetchCalls, 1);
  });

  it("handles service token common_name and refreshes JWKS on rotated kid", async () => {
    const key1 = await createRsaTestKey("kid-1");
    const key2 = await createRsaTestKey("kid-2");
    let activeKeys = [key1.publicJwk];
    let fetchCalls = 0;
    const fetcher: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ keys: activeKeys }), { status: 200 });
    };

    const env = {
      ACCESS_MODE: "enforce",
      ACCESS_TEAM_DOMAIN: "skogai.cloudflareaccess.com",
      ACCESS_AUD: "aud-tag-123",
    };

    const jwt1 = await signAccessJwt({
      key: key1,
      common_name: "svc-automation",
      sub: "",
      aud: "aud-tag-123",
    });
    const res1 = await verifyAccessJwt(
      new Request("https://mail.skogai.se/mcp", {
        headers: { "Cf-Access-Jwt-Assertion": jwt1 },
      }),
      env,
      { fetcher },
    );
    assert.equal(res1.email, "svc-automation");
    assert.equal(fetchCalls, 1);

    activeKeys = [key2.publicJwk];
    const jwt2 = await signAccessJwt({
      key: key2,
      common_name: "svc-automation-2",
      aud: ["aud-tag-123"],
    });
    const res2 = await verifyAccessJwt(
      new Request("https://mail.skogai.se/mcp", {
        headers: { "Cf-Access-Jwt-Assertion": jwt2 },
      }),
      env,
      { fetcher },
    );
    assert.equal(res2.email, "svc-automation-2");
    assert.equal(fetchCalls, 2);
  });

  it("rejects wrong signature, wrong aud, wrong iss, expired, and future nbf tokens", async () => {
    const goodKey = await createRsaTestKey("kid-1");
    const rogueKey = await createRsaTestKey("kid-1");
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ keys: [goodKey.publicJwk] }), { status: 200 });
    const env = {
      ACCESS_MODE: "enforce",
      ACCESS_TEAM_DOMAIN: "skogai.cloudflareaccess.com",
      ACCESS_AUD: "aud-expected",
    };
    const nowSec = Math.floor(Date.now() / 1000);

    const cases = [
      await signAccessJwt({ key: rogueKey, aud: "aud-expected" }),
      await signAccessJwt({ key: goodKey, aud: "wrong-aud" }),
      await signAccessJwt({ key: goodKey, aud: "aud-expected", iss: "https://evil.example" }),
      await signAccessJwt({ key: goodKey, aud: "aud-expected", exp: nowSec - 60 }),
      await signAccessJwt({ key: goodKey, aud: "aud-expected", nbf: nowSec + 120 }),
    ];

    for (const token of cases) {
      await assert.rejects(
        () =>
          verifyAccessJwt(
            new Request("https://mail.skogai.se/api/config", {
              headers: { "Cf-Access-Jwt-Assertion": token },
            }),
            env,
            { fetcher },
          ),
        (err: unknown) => err instanceof HttpError && err.status === 401,
      );
    }
  });
});
