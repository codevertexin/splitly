/**
 * FREE entry eligibility — mirrors splitlyMembershipPolicy.ts (finalization).
 * Run: node --test tests/unit/splitlyMembershipPolicy.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const APP_CODE = "SPLITLY";

function extractMembershipArray(payload) {
  if (Array.isArray(payload.memberships)) return { ok: true, list: payload.memberships };
  if (Array.isArray(payload.app_memberships)) return { ok: true, list: payload.app_memberships };
  return { ok: false, code: "membership_evidence_missing", message: "missing" };
}

function appCodeOf(m) {
  return (m.app_code ?? m.app ?? "").trim().toUpperCase();
}

function evaluateSplitlyMembershipAPlus(payload) {
  // NON-NORMATIVE local hook only — not required from Auth Core.
  if (payload.security_access_prohibited === true) {
    return { allow: false, code: "security_access_prohibited", message: "prohibited" };
  }
  const extracted = extractMembershipArray(payload);
  const list = extracted.ok && Array.isArray(extracted.list) ? extracted.list : [];
  const splitlyRows = list.filter((m) => m && typeof m === "object" && appCodeOf(m) === APP_CODE);
  const hasActiveSplitly = splitlyRows.some(
    (m) => (m.status ?? "").trim().toLowerCase() === "active",
  );
  if (hasActiveSplitly) return { allow: true, outcome: "ALLOW" };
  return { allow: true, outcome: "ALLOW_FREE" };
}

describe("GLOBAL-FREE entry (final candidate)", () => {
  it("first entry without memberships → ALLOW_FREE", () => {
    const d = evaluateSplitlyMembershipAPlus({ memberships: [] });
    assert.equal(d.allow, true);
    assert.equal(d.outcome, "ALLOW_FREE");
  });

  it("missing memberships array → ALLOW_FREE (not entry deny)", () => {
    const d = evaluateSplitlyMembershipAPlus({});
    assert.equal(d.allow, true);
    assert.equal(d.outcome, "ALLOW_FREE");
  });

  it("unrelated app memberships only → ALLOW_FREE", () => {
    const d = evaluateSplitlyMembershipAPlus({
      memberships: [{ app_code: "STARTLY", status: "active" }],
    });
    assert.equal(d.allow, true);
    assert.equal(d.outcome, "ALLOW_FREE");
  });

  it("FREE without paid / without enrollment → ALLOW_FREE", () => {
    const d = evaluateSplitlyMembershipAPlus({ memberships: [] });
    assert.equal(d.allow, true);
    assert.equal(d.outcome, "ALLOW_FREE");
  });

  it("SPLITLY active → ALLOW (still FREE-capable; LIVE separate)", () => {
    const d = evaluateSplitlyMembershipAPlus({
      memberships: [{ app_code: "SPLITLY", status: "active" }],
    });
    assert.equal(d.allow, true);
    assert.equal(d.outcome, "ALLOW");
  });

  for (const status of ["pending", "blocked", "inactive", "revoked", "weird", ""]) {
    it(`functional status '${status || "(empty)"}' does NOT deny FREE entry`, () => {
      const d = evaluateSplitlyMembershipAPlus({
        memberships: [{ app_code: "SPLITLY", status }],
      });
      assert.equal(d.allow, true);
      assert.equal(d.outcome, "ALLOW_FREE");
    });
  }

  it("absence of security_access_prohibited is normal → ALLOW_FREE", () => {
    const d = evaluateSplitlyMembershipAPlus({ memberships: [] });
    assert.equal(d.allow, true);
    assert.equal("security_access_prohibited" in d, false);
  });

  it("non-normative local hook security_access_prohibited=true → DENY", () => {
    const d = evaluateSplitlyMembershipAPlus({
      memberships: [],
      security_access_prohibited: true,
    });
    assert.equal(d.allow, false);
    assert.equal(d.code, "security_access_prohibited");
  });
});
