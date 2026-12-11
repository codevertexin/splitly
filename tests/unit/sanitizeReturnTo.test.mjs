/**
 * T-HYGIENE-RETURN-TO — mirrors src/lib/ssoReturnTo sanitizeReturnTo rules.
 * Run: node --test tests/unit/sanitizeReturnTo.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const DEFAULT_SSO_RETURN = "/dashboard";

function isForbiddenSsoReturnPath(raw) {
  if (!raw || typeof raw !== "string") return false;
  const value = raw.trim();
  if (/[?&](ticket|app)=/i.test(value)) return true;
  const pathOnly = value.split("?")[0]?.split("#")[0]?.toLowerCase().replace(/\/+$/, "") || "/";
  if (pathOnly === "/callback" || pathOnly === "/sso/callback") return true;
  return false;
}

function sanitizeReturnTo(raw) {
  if (!raw || typeof raw !== "string") return DEFAULT_SSO_RETURN;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return DEFAULT_SSO_RETURN;
  if (trimmed.startsWith("//")) return DEFAULT_SSO_RETURN;
  if (/^https?:\/\//i.test(trimmed)) return DEFAULT_SSO_RETURN;
  if (trimmed.includes("\\")) return DEFAULT_SSO_RETURN;
  if (isForbiddenSsoReturnPath(trimmed)) return DEFAULT_SSO_RETURN;
  return trimmed.split("#")[0] || DEFAULT_SSO_RETURN;
}

describe("sanitizeReturnTo", () => {
  it("allows relative dashboard", () => {
    assert.equal(sanitizeReturnTo("/dashboard"), "/dashboard");
  });
  it("rejects external origins", () => {
    assert.equal(sanitizeReturnTo("https://evil.example/x"), DEFAULT_SSO_RETURN);
  });
  it("rejects ticket-bearing paths", () => {
    assert.equal(sanitizeReturnTo("/groups?ticket=abc"), DEFAULT_SSO_RETURN);
  });
  it("rejects callback path", () => {
    assert.equal(sanitizeReturnTo("/sso/callback"), DEFAULT_SSO_RETURN);
  });
});
