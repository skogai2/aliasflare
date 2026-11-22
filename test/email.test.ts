import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Store } from "../src/db.ts";
import { handleEmail } from "../src/email.ts";
import { baseEnv, fakeMessage } from "./helpers.ts";

describe("email routing handler", () => {
  it("auto-creates aliases, strips pixels, tags OTP subjects, and maps reverse reply", async () => {
    const { env, recorder } = baseEnv();
    const store = await new Store(env.DB).init();
    const msg = fakeMessage({
      from: "verify@acme.com",
      to: "acme@skogai.se",
      subject: "Verify login",
      text: "Your login verification code is 742910.",
      html: '<p>Your login verification code is 742910.</p><img src="https://acme.com/p" width="1" height="1">',
    });

    const outcome = await handleEmail(msg.message, env, undefined, { store });
    assert.equal(outcome.action, "rewrite");
    assert.equal(outcome.code, "742910");
    assert.equal(outcome.pixels, 1);
    assert.match(outcome.replyTo ?? "", /^reply\+[a-z0-9]+@skogai\.se$/);
    assert.equal(recorder.sent.length, 1);

    const forwarded = recorder.sent[0]!;
    assert.equal(forwarded.to, "owner@gmail.com");
    assert.equal(forwarded.subject, "[742910] Verify login");
    assert.equal(forwarded.headers?.["X-Skogmail-Alias"], "acme@skogai.se");
    assert.doesNotMatch(forwarded.html ?? "", /width="1"/);

    const alias = await store.getAlias("acme@skogai.se");
    assert.ok(alias);
    assert.equal(alias.forwarded, 1);
    assert.equal(alias.auto, 1);

    const code = await store.latestCode({ address: "acme@skogai.se" });
    assert.equal(code?.code, "742910");
  });

  it("rejects unknown aliases when AUTO_CREATE=false and blocks disabled aliases", async () => {
    const { env } = baseEnv({ AUTO_CREATE: "false" });
    const store = await new Store(env.DB).init();

    const unknown = fakeMessage({ to: "nobody@skogai.se" });
    const out1 = await handleEmail(unknown.message, env, undefined, { store });
    assert.equal(out1.action, "reject");
    assert.equal(out1.reason, "unknown");
    assert.equal(unknown.rejected, "Address does not exist");

    const alias = await store.createAlias("shop@skogai.se", "Shop", 0);
    await store.updateAlias(alias!.id, { enabled: false });

    const blocked = fakeMessage({ to: "shop@skogai.se", from: "promo@shop.com" });
    const out2 = await handleEmail(blocked.message, env, undefined, { store });
    assert.equal(out2.action, "reject");
    assert.equal(out2.reason, "disabled");
    assert.equal((await store.getAlias("shop@skogai.se"))?.blocked, 1);
  });

  it("supports passthrough forwarding and fallback on binding send error", async () => {
    const { env: passthroughEnv } = baseEnv({ FORWARD_MODE: "passthrough" });
    const msg1 = fakeMessage({ to: "direct@skogsund.se" });
    const out1 = await handleEmail(msg1.message, passthroughEnv);
    assert.equal(out1.action, "forward");
    assert.equal(msg1.forwarded.length, 1);
    assert.equal(msg1.forwarded[0]?.rcptTo, "owner@gmail.com");

    const { env: failingEnv } = baseEnv({
      EMAIL: {
        async send() {
          throw new Error("domain not onboarded");
        },
      },
    });
    const msg2 = fakeMessage({ to: "fallback@skogai.se" });
    const out2 = await handleEmail(msg2.message, failingEnv);
    assert.equal(out2.action, "forward-fallback");
    assert.equal(msg2.forwarded.length, 1);
  });

  it("routes owner replies back via reverse alias while rejecting spoofed senders and hiding destination", async () => {
    const { env, recorder } = baseEnv();
    const store = await new Store(env.DB).init();

    const inbound = fakeMessage({
      from: "support@vendor.com",
      to: "vendor@skogai.se",
      subject: "Ticket #1",
      text: "How can we help?",
    });
    const inOutcome = await handleEmail(inbound.message, env, undefined, { store });
    const replyTo = inOutcome.replyTo!;

    const spoofed = fakeMessage({
      from: "attacker@evil.com",
      to: replyTo,
      subject: "Re: Ticket #1",
      text: "Spoof",
    });
    const spoofOut = await handleEmail(spoofed.message, env, undefined, { store });
    assert.equal(spoofOut.action, "reject");
    assert.equal(spoofOut.reason, "not-owner");

    const dmarcFail = fakeMessage({
      from: "owner@gmail.com",
      to: replyTo,
      subject: "Re: Ticket #1",
      text: "Spoof auth",
      headers: { "authentication-results": "mx.cloudflare.net; dmarc=fail" },
    });
    const dmarcOut = await handleEmail(dmarcFail.message, env, undefined, { store });
    assert.equal(dmarcOut.action, "reject");
    assert.equal(dmarcOut.reason, "not-owner");

    const validReply = fakeMessage({
      from: "owner@gmail.com",
      to: replyTo,
      subject: "Re: [123456] Ticket #1",
      text: "Thanks! Contact owner@gmail.com or reply.",
      headers: { "authentication-results": "mx.cloudflare.net; spf=pass; dkim=pass" },
    });
    const replyOut = await handleEmail(validReply.message, env, undefined, { store });
    assert.equal(replyOut.action, "reply");
    assert.equal(replyOut.via, "cloudflare");

    const sentReply = recorder.sent.at(-1)!;
    assert.equal(sentReply.to, "support@vendor.com");
    assert.equal(sentReply.from, "vendor@skogai.se");
    assert.equal(sentReply.subject, "Re: Ticket #1");
    assert.doesNotMatch(sentReply.text ?? "", /owner@gmail\.com/);
    assert.match(sentReply.text ?? "", /vendor@skogai\.se/);
  });
});
