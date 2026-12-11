/**
 * Splitly FREE entry eligibility after successful Auth Core consume + verified identity.
 *
 * Normative (Kit REV05 / REC-08 / GLOBAL-FREE / Auth Core central resolution):
 * - Successful consume-sso-ticket + verified central identity → FREE entry eligible.
 * - Auth Core app membership is data only — not an indiscriminate FREE-entry gate.
 * - Pending/inactive/revoked/blocked functional statuses MUST NOT deny FREE entry.
 * - Other apps' memberships MUST NOT affect Splitly FREE eligibility.
 * - Empty/absent SPLITLY membership → ALLOW_FREE (GLOBAL-FREE-03).
 * - Protected/domain/paid actions remain independently authorized (L4/L5).
 * - Ticket/identity/app validation failures remain fail-closed upstream.
 *
 * Non-normative local hook:
 * - `security_access_prohibited` is NOT on the Auth Core wire and is NOT a normative
 *   central guarantee. Optional consumer-local defensive check only; absence must not
 *   block FREE entry or deployment. No current wire dependency.
 */

export type MembershipRow = {
  app_code?: string;
  app?: string;
  status?: string;
};

export type MembershipDecision =
  | { allow: true; outcome: "ALLOW" | "ALLOW_FREE"; note?: string }
  | { allow: false; code: string; message: string };

const APP_CODE = "SPLITLY";

/** Prefer `memberships`; fall back to `app_memberships`. */
export function extractMembershipArray(payload: {
  memberships?: unknown;
  app_memberships?: unknown;
}): { ok: true; list: MembershipRow[] } | { ok: false; code: string; message: string } {
  if (Array.isArray(payload.memberships)) {
    return { ok: true, list: payload.memberships as MembershipRow[] };
  }
  if (Array.isArray(payload.app_memberships)) {
    return { ok: true, list: payload.app_memberships as MembershipRow[] };
  }
  return {
    ok: false,
    code: "membership_evidence_missing",
    message: "Auth Core consume payload lacks memberships array",
  };
}

function appCodeOf(m: MembershipRow): string {
  return (m.app_code ?? m.app ?? "").trim().toUpperCase();
}

/**
 * FREE-entry gate for local operational session mint (not LIVE/paid/domain authz).
 * Does not deny on functional membership statuses.
 */
export function evaluateSplitlyMembershipAPlus(payload: {
  memberships?: unknown;
  app_memberships?: unknown;
  /**
   * NON-NORMATIVE consumer-local defensive hook only.
   * Not emitted by Auth Core today; not required; not a deployment dependency.
   */
  security_access_prohibited?: unknown;
}): MembershipDecision {
  // Defensive local hook only — central contract does not define this field.
  if (payload.security_access_prohibited === true) {
    return {
      allow: false,
      code: "security_access_prohibited",
      message: "Local defensive security_access_prohibited hook denied entry (non-normative)",
    };
  }

  const extracted = extractMembershipArray(payload);
  // Missing array after successful consume: treat as no memberships for FREE entry.
  const list = extracted.ok && Array.isArray(extracted.list) ? extracted.list : [];

  const splitlyRows = list.filter((m) => {
    if (!m || typeof m !== "object") return false;
    return appCodeOf(m) === APP_CODE;
  });

  const hasActiveSplitly = splitlyRows.some((m) => {
    const status = (m.status ?? "").trim().toLowerCase();
    return status === "active";
  });

  if (hasActiveSplitly) {
    return {
      allow: true,
      outcome: "ALLOW",
      note: "SPLITLY active membership present; FREE entry allowed; LIVE/domain still separate",
    };
  }

  return {
    allow: true,
    outcome: "ALLOW_FREE",
    note:
      "FREE entry per GLOBAL-FREE / REC-08 after successful consume + verified identity; " +
      "functional membership status is not an entry gate",
  };
}
