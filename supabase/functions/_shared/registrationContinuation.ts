/**
 * Splitly registration continuation (post-auth Create Account grant).
 * Server-side single-use; not a product session; not Auth Core wire.
 */

const APP_CODE = "SPLITLY";
const TTL_MS = 20 * 60 * 1000;

export type ContinuationRow = {
  id: string;
  token_hash: string;
  codevertex_user_id: string;
  app_code: string;
  status: string;
  expires_at: string;
};

export async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function mintContinuationToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function insertPendingContinuation(
  admin: { from: (t: string) => any },
  codevertexUserId: string,
): Promise<{ token: string } | { error: string }> {
  const token = mintContinuationToken();
  const token_hash = await sha256Hex(token);
  const expires_at = new Date(Date.now() + TTL_MS).toISOString();

  const { error } = await admin.from("registration_continuations").insert({
    token_hash,
    codevertex_user_id: codevertexUserId,
    app_code: APP_CODE,
    status: "pending",
    expires_at,
  });

  if (error) return { error: error.message };
  return { token };
}

/**
 * Atomic claim: pending + unexpired → consumed.
 * Returns row on success; null if missing/expired/replayed/wrong app.
 */
export async function claimContinuation(
  admin: { from: (t: string) => any },
  rawToken: string,
): Promise<
  | { ok: true; row: ContinuationRow }
  | { ok: false; code: string; message: string }
> {
  if (!rawToken || typeof rawToken !== "string" || rawToken.trim().length < 32) {
    return {
      ok: false,
      code: "registration_grant_missing",
      message: "Registration continuation token is required",
    };
  }

  const token_hash = await sha256Hex(rawToken.trim());
  const nowIso = new Date().toISOString();

  const { data, error } = await admin
    .from("registration_continuations")
    .update({
      status: "consumed",
      consumed_at: nowIso,
    })
    .eq("token_hash", token_hash)
    .eq("status", "pending")
    .eq("app_code", APP_CODE)
    .gt("expires_at", nowIso)
    .select(
      "id, token_hash, codevertex_user_id, app_code, status, expires_at",
    )
    .maybeSingle();

  if (error) {
    return { ok: false, code: "db_error", message: error.message };
  }

  if (!data) {
    // Distinguish expired vs missing/replayed for UX (best-effort read).
    const { data: existing } = await admin
      .from("registration_continuations")
      .select("status, expires_at, app_code")
      .eq("token_hash", token_hash)
      .maybeSingle();

    if (!existing) {
      return {
        ok: false,
        code: "registration_grant_missing",
        message: "Registration grant not found",
      };
    }
    if (existing.app_code !== APP_CODE) {
      return {
        ok: false,
        code: "registration_grant_wrong_app",
        message: "Registration grant is not for SPLITLY",
      };
    }
    if (existing.status === "consumed") {
      return {
        ok: false,
        code: "registration_grant_replayed",
        message: "Registration grant already used",
      };
    }
    if (new Date(existing.expires_at).getTime() <= Date.now()) {
      return {
        ok: false,
        code: "registration_grant_expired",
        message: "Registration grant expired; restart Create Account",
      };
    }
    return {
      ok: false,
      code: "registration_grant_missing",
      message: "Registration grant cannot be claimed",
    };
  }

  return { ok: true, row: data as ContinuationRow };
}
