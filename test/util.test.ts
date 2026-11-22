import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cleanReplySubject,
  extractCode,
  flag,
  forwardMode,
  isValidLocal,
  makeLocal,
  parseDomains,
  replaceAllCI,
  splitAddress,
  stripTrackers,
} from "../src/util.ts";

describe("util", () => {
  it("extracts OTP codes with context and avoids IPs, URLs, decimals, and dates", () => {
    assert.equal(extractCode("Your verification code", "Use 482910 to sign in."), "482910");
    assert.equal(extractCode("Login", "991234 is your one-time code"), "991234");
    assert.equal(extractCode("Security PIN 7319", "Please keep safe"), "7319");
    assert.equal(
      extractCode("Order shipped", "Tracking https://example.com:8080/998877 IP 192.168.1.123 v2.1234"),
      null,
    );
    assert.equal(extractCode("Receipt", "Total $1234.56 on 2026-11-22"), null);
  });

  it("strips tracking pixels and leaves content images intact", () => {
    const html = [
      '<p>Hello</p>',
      '<img src="https://t.example/open.gif" width="1" height="1" alt="">',
      '<img src="https://t.example/hidden.png" style="display: none">',
      '<img src="https://t.example/beacon?track=1">',
      '<img src="https://cdn.example/logo.png" width="240" height="80" alt="Logo">',
    ].join("");
    const result = stripTrackers(html);
    assert.equal(result.removed, 3);
    assert.match(result.html, /logo\.png/);
    assert.doesNotMatch(result.html, /open\.gif/);
    assert.doesNotMatch(result.html, /hidden\.png/);
    assert.doesNotMatch(result.html, /beacon/);
  });

  it("validates and generates alias local parts", () => {
    assert.equal(isValidLocal("github.k3f9"), true);
    assert.equal(isValidLocal("a"), true);
    assert.equal(isValidLocal("reply+abc"), false);
    assert.equal(isValidLocal("bad..dot"), false);
    assert.equal(isValidLocal(".leading"), false);
    assert.equal(isValidLocal("Upper"), false);

    const noted = makeLocal("GitHub Enterprise");
    assert.match(noted, /^github-enterprise\.[a-z0-9]{4}$/);
    const random = makeLocal("");
    assert.match(random, /^[a-z0-9]{8}$/);
  });

  it("parses domains, addresses, flags, forward modes, and reply subjects", () => {
    assert.deepEqual(parseDomains({ DOMAIN: " skogai.se, skogsund.se , none " }), [
      "skogai.se",
      "skogsund.se",
    ]);
    assert.deepEqual(splitAddress("Shop@Skogai.SE "), { local: "shop", domain: "skogai.se" });
    assert.equal(splitAddress("invalid"), null);
    assert.equal(flag("false", true), false);
    assert.equal(flag("0", true), false);
    assert.equal(flag("true", false), true);
    assert.equal(forwardMode({ FORWARD_MODE: "forward" }), "passthrough");
    assert.equal(forwardMode({ FORWARD_MODE: "passthrough" }), "passthrough");
    assert.equal(forwardMode({ FORWARD_MODE: "rewrite" }), "rewrite");
    assert.equal(cleanReplySubject("Re: [482910] Login link"), "Re: Login link");
    assert.equal(
      replaceAllCI("On Mon Owner@GMAIL.com wrote", "owner@gmail.com", "alias@skogai.se"),
      "On Mon alias@skogai.se wrote",
    );
  });
});
