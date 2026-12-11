/**
 * Runtime regression: CORS preflight Response construction (Deno).
 * Run: deno test --allow-env supabase/functions/_shared/cors_preflight_test.ts
 *
 * Root cause (P3B-T04): new Response("ok", { status: 204 }) throws
 * TypeError: Response with null body status cannot have body
 * → hosted OPTIONS EDGE_FUNCTION_ERROR / HTTP 500.
 */
import { assertEquals, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { corsHeadersForRequest, preflightResponse } from "./cors.ts";

function req(method: string, origin: string | null, extra: Record<string, string> = {}): Request {
  const headers = new Headers(extra);
  if (origin) headers.set("Origin", origin);
  return new Request("https://zgxfwwalgrebytwranal.supabase.co/functions/v1/registration-complete", {
    method,
    headers,
  });
}

Deno.test("constructing Response with 204 and non-null body throws (Deno/Fetch invariant)", () => {
  assertThrows(
    () => new Response("ok", { status: 204 }),
    TypeError,
    "null body status",
  );
});

Deno.test("constructing Response with 204 and null body succeeds", () => {
  const r = new Response(null, { status: 204 });
  assertEquals(r.status, 204);
  assertEquals(r.body, null);
});

Deno.test("allowed-origin OPTIONS → 204, empty body, ACAO + allow headers", async () => {
  Deno.env.set("SUPABASE_URL", "https://zgxfwwalgrebytwranal.supabase.co");
  const r = preflightResponse(req("OPTIONS", "https://splitly.codevertex.cc", {
    "Access-Control-Request-Method": "POST",
    "Access-Control-Request-Headers": "content-type",
  }));
  assertEquals(r.status, 204);
  assertEquals(r.body, null);
  assertEquals(r.headers.get("Access-Control-Allow-Origin"), "https://splitly.codevertex.cc");
  assertEquals(r.headers.get("Access-Control-Allow-Methods")?.includes("POST"), true);
  assertEquals(r.headers.get("Access-Control-Allow-Headers")?.toLowerCase().includes("content-type"), true);
  assertEquals(r.headers.get("Vary"), "Origin");
  const text = await r.text();
  assertEquals(text, "");
});

Deno.test("disallowed-origin OPTIONS → 403, no ACAO echo", () => {
  Deno.env.set("SUPABASE_URL", "https://zgxfwwalgrebytwranal.supabase.co");
  const r = preflightResponse(req("OPTIONS", "https://evil.example", {
    "Access-Control-Request-Method": "POST",
  }));
  assertEquals(r.status, 403);
  assertEquals(r.body, null);
  assertEquals(r.headers.get("Access-Control-Allow-Origin"), null);
});

Deno.test("corsHeadersForRequest sets Cache-safe allowlist only for known origins", () => {
  Deno.env.set("SUPABASE_URL", "https://zgxfwwalgrebytwranal.supabase.co");
  const ok = corsHeadersForRequest(req("POST", "https://splitly.codevertex.cc"));
  assertEquals(ok["Access-Control-Allow-Origin"], "https://splitly.codevertex.cc");
  const bad = corsHeadersForRequest(req("POST", "https://evil.example"));
  assertEquals(bad["Access-Control-Allow-Origin"], undefined);
});
