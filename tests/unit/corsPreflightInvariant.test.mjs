/**
 * Fetch/HTTP invariant mirrored in Node (same defect class as Deno hosted OPTIONS).
 * Run: node --test tests/unit/corsPreflightInvariant.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

describe("CORS preflight Response invariant (P3B-T04)", () => {
  it("status 204 with non-null body is rejected by Response constructor", () => {
    assert.throws(() => new Response("ok", { status: 204 }), /204|null body|Invalid response status/i);
  });

  it("status 204 with null body is valid and empty", async () => {
    const r = new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "https://splitly.codevertex.cc",
        "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
        "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
        Vary: "Origin",
      },
    });
    assert.equal(r.status, 204);
    assert.equal(r.body, null);
    assert.equal(r.headers.get("Access-Control-Allow-Origin"), "https://splitly.codevertex.cc");
    assert.equal(await r.text(), "");
  });

  it("sensitive JSON responses must advertise no-store", () => {
    const headers = {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
    };
    const r = new Response(JSON.stringify({ ok: false, code: "registration_grant_missing" }), {
      status: 400,
      headers,
    });
    assert.equal(r.headers.get("Cache-Control"), "no-store");
    assert.equal(r.headers.get("Pragma"), "no-cache");
  });
});
