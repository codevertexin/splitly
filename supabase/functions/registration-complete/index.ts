/**
 * Explicit Splitly Create Account after verified post-auth continuation.
 * Does not consume SSO tickets. Does not mint session without a claimed grant.
 */
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { corsHeadersForRequest, preflightResponse } from "../_shared/cors.ts";
import { claimContinuation } from "../_shared/registrationContinuation.ts";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const SSO_PLACEHOLDER_EMAIL_DOMAIN = "sso.codevertex.local";

type ErrorBody = {
  ok: false;
  step: string;
  code: string;
  message: string;
};

function jsonResponse(req: Request, body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeadersForRequest(req),
      "Content-Type": "application/json",
      // SEC-R01: continuation / session responses must not be cached.
      "Cache-Control": "no-store",
      Pragma: "no-cache",
    },
  });
}

function fail(req: Request, step: string, code: string, message: string, status = 400) {
  return jsonResponse(req, { ok: false, step, code, message } satisfies ErrorBody, status);
}

function requireEnv(name: string): string | null {
  return Deno.env.get(name)?.trim() || null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function resolveEmail(email: string | null | undefined, codevertexUserId: string): string {
  const fromCore = email?.trim();
  if (fromCore) return fromCore;
  return `${codevertexUserId}@${SSO_PLACEHOLDER_EMAIL_DOMAIN}`;
}

function normalizeUsernameCandidate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9._-]+/g, "")
    .replace(/^[._-]+/, "")
    .replace(/[._-]+$/, "");
  if (normalized.length < 3) return null;
  return normalized.slice(0, 30);
}

function deriveSafeUsername(
  username: string | null | undefined,
  codevertexUserId: string,
  email: string,
): string {
  const fromPayload = normalizeUsernameCandidate(username);
  if (fromPayload) return fromPayload;
  const fromEmail = normalizeUsernameCandidate(email.split("@")[0] ?? "");
  if (fromEmail) return fromEmail;
  const shortId =
    codevertexUserId.replace(/[^a-zA-Z0-9]/g, "").toLowerCase().slice(0, 8) || "unknown";
  return `user_${shortId}`;
}

function isDuplicateEmailCreateUserError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { message?: string; status?: number; code?: string };
  const msg = (e.message ?? "").toLowerCase();
  const code = (e.code ?? "").toLowerCase();
  return (
    e.status === 422 ||
    code === "email_exists" ||
    msg.includes("already been registered") ||
    msg.includes("already registered") ||
    msg.includes("user already registered") ||
    msg.includes("email address is already")
  );
}

async function createSessionViaMagicLink(
  admin: SupabaseClient,
  anon: SupabaseClient,
  email: string,
): Promise<{ access_token: string; refresh_token: string } | { error: ErrorBody }> {
  const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email,
  });
  if (linkError) {
    return {
      error: {
        ok: false,
        step: "generate_link",
        code: "generate_link_failed",
        message: linkError.message,
      },
    };
  }
  const tokenHash = linkData?.properties?.hashed_token;
  if (!isNonEmptyString(tokenHash)) {
    return {
      error: {
        ok: false,
        step: "generate_link",
        code: "missing_token_hash",
        message: "generateLink did not return properties.hashed_token",
      },
    };
  }
  const { data: sessionData, error: verifyError } = await anon.auth.verifyOtp({
    type: "email",
    token_hash: tokenHash,
  });
  if (verifyError) {
    return {
      error: {
        ok: false,
        step: "verify_otp",
        code: "verify_otp_failed",
        message: verifyError.message,
      },
    };
  }
  const accessToken = sessionData.session?.access_token;
  const refreshToken = sessionData.session?.refresh_token;
  if (!accessToken || !refreshToken) {
    return {
      error: {
        ok: false,
        step: "verify_otp",
        code: "missing_session",
        message: "verifyOtp succeeded but session tokens are missing",
      },
    };
  }
  return { access_token: accessToken, refresh_token: refreshToken };
}

/**
 * ADP-R01 / SEC-R03: on duplicate email, never link by email alone.
 * Safe recovery paths:
 * 1) Profile already bound to this codevertex_user_id.
 * 2) Auth user exists for email with matching user_metadata.codevertex_user_id
 *    (partial createUser success without profile) → create missing profile only.
 */
async function resolveDuplicateWithoutUnsafeLink(
  admin: SupabaseClient,
  codevertexUserId: string,
  email: string,
  profileFields: {
    username: string;
    full_name: string | null;
    avatar_url: string | null;
    preferred_language: string;
    default_currency: string;
    timezone: string;
  },
): Promise<{ localUserId: string } | { error: ErrorBody }> {
  const { data: bound, error } = await admin
    .from("profiles")
    .select("id")
    .eq("codevertex_user_id", codevertexUserId)
    .maybeSingle();
  if (error) {
    return {
      error: {
        ok: false,
        step: "identity_reconciliation",
        code: "db_error",
        message: error.message,
      },
    };
  }
  if (bound?.id) {
    return { localUserId: bound.id as string };
  }

  // Partial-failure recovery: locate existing auth user via admin generateLink (no email-only link).
  const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email,
  });
  if (linkError || !linkData?.user?.id) {
    return {
      error: {
        ok: false,
        step: "identity_reconciliation",
        code: "reconciliation_required",
        message:
          "Duplicate email reported but local auth user could not be resolved safely; Owner intervention required",
      },
    };
  }

  const authUser = linkData.user;
  const metaCv = (
    authUser.user_metadata as { codevertex_user_id?: unknown } | null | undefined
  )?.codevertex_user_id;
  if (typeof metaCv !== "string" || metaCv.trim() !== codevertexUserId) {
    return {
      error: {
        ok: false,
        step: "identity_reconciliation",
        code: "reconciliation_required",
        message:
          "Existing local account email matches Core identity but is not bound to codevertex_user_id; automatic email linking is disabled",
      },
    };
  }

  const { error: insertProfileError } = await admin.from("profiles").insert({
    id: authUser.id,
    codevertex_user_id: codevertexUserId,
    username: profileFields.username,
    full_name: profileFields.full_name,
    avatar_url: profileFields.avatar_url,
    preferred_language: profileFields.preferred_language,
    default_currency: profileFields.default_currency,
    timezone: profileFields.timezone,
  });

  if (insertProfileError) {
    const { data: raced, error: raceErr } = await admin
      .from("profiles")
      .select("id")
      .eq("codevertex_user_id", codevertexUserId)
      .maybeSingle();
    if (!raceErr && raced?.id) {
      return { localUserId: raced.id as string };
    }
    return {
      error: {
        ok: false,
        step: "create_profile",
        code: "db_error",
        message: insertProfileError.message,
      },
    };
  }

  return { localUserId: authUser.id };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return preflightResponse(req);
  if (req.method !== "POST") {
    return fail(req, "method", "method_not_allowed", "POST required", 405);
  }

  const supabaseUrl = requireEnv("SUPABASE_URL");
  const anonKey = requireEnv("SUPABASE_ANON_KEY");
  const serviceKey = requireEnv("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceKey) {
    return fail(req, "env", "missing_secrets", "Missing SUPABASE_* secrets", 500);
  }

  let body: {
    continuation_token?: unknown;
    email?: unknown;
    full_name?: unknown;
    username?: unknown;
    preferred_language?: unknown;
    avatar_url?: unknown;
    timezone?: unknown;
    default_currency?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return fail(req, "validate_body", "invalid_json", "Request body must be JSON");
  }

  const rawToken = body.continuation_token;
  if (!isNonEmptyString(rawToken)) {
    return fail(
      req,
      "validate_body",
      "registration_grant_missing",
      "continuation_token is required",
    );
  }

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const anon = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const claim = await claimContinuation(admin, rawToken);
  if (!claim.ok) {
    const status = claim.code === "db_error" ? 500 : 403;
    return fail(req, "registration_grant", claim.code, claim.message, status);
  }

  const codevertexUserId = claim.row.codevertex_user_id;

  // Idempotent: profile already exists for this Core id → mint session only.
  const { data: existingProfile, error: findError } = await admin
    .from("profiles")
    .select("id")
    .eq("codevertex_user_id", codevertexUserId)
    .maybeSingle();

  if (findError) {
    return fail(req, "find_profile", "db_error", findError.message, 500);
  }

  const email = resolveEmail(
    typeof body.email === "string" ? body.email : null,
    codevertexUserId,
  );

  let localUserId: string;

  if (existingProfile?.id) {
    localUserId = existingProfile.id as string;
  } else {
    const { data: createdUser, error: createUserError } = await admin.auth.admin.createUser({
      email,
      email_confirm: true,
      user_metadata: {
        codevertex_user_id: codevertexUserId,
        full_name: typeof body.full_name === "string" ? body.full_name : null,
        username: typeof body.username === "string" ? body.username : null,
      },
    });

    const safeUsername = deriveSafeUsername(
      typeof body.username === "string" ? body.username : null,
      codevertexUserId,
      email,
    );
    const profileFields = {
      username: safeUsername,
      full_name: typeof body.full_name === "string" ? body.full_name : null,
      avatar_url: typeof body.avatar_url === "string" ? body.avatar_url : null,
      preferred_language:
        typeof body.preferred_language === "string" ? body.preferred_language : "en",
      default_currency:
        typeof body.default_currency === "string" ? body.default_currency : "EUR",
      timezone: typeof body.timezone === "string" ? body.timezone : "UTC",
    };

    if (createUserError || !createdUser?.user) {
      if (createUserError && isDuplicateEmailCreateUserError(createUserError)) {
        const linkResult = await resolveDuplicateWithoutUnsafeLink(
          admin,
          codevertexUserId,
          email,
          profileFields,
        );
        if ("error" in linkResult) {
          return jsonResponse(req, linkResult.error, 409);
        }
        localUserId = linkResult.localUserId;
      } else {
        return fail(
          req,
          "create_auth_user",
          "create_user_failed",
          createUserError?.message ?? "auth.admin.createUser returned no user",
          500,
        );
      }
    } else {
      localUserId = createdUser.user.id;
      const { error: insertProfileError } = await admin.from("profiles").insert({
        id: localUserId,
        codevertex_user_id: codevertexUserId,
        username: profileFields.username,
        full_name: profileFields.full_name,
        avatar_url: profileFields.avatar_url,
        preferred_language: profileFields.preferred_language,
        default_currency: profileFields.default_currency,
        timezone: profileFields.timezone,
      });

      if (insertProfileError) {
        // SEC-R03: prefer race-winner profile for same Core id; do not delete auth user.
        const { data: raced, error: raceErr } = await admin
          .from("profiles")
          .select("id")
          .eq("codevertex_user_id", codevertexUserId)
          .maybeSingle();
        if (!raceErr && raced?.id) {
          localUserId = raced.id as string;
        } else {
          // Contained partial state: auth user exists with matching metadata; grant already
          // consumed. Caller must obtain a fresh continuation (Sign In / Create Account) so
          // duplicate-email recovery can complete the missing profile.
          return fail(
            req,
            "create_profile",
            "partial_account_creation",
            insertProfileError.message,
            500,
          );
        }
      }
    }
  }

  const sessionResult = await createSessionViaMagicLink(admin, anon, email);
  if ("error" in sessionResult) {
    const status = sessionResult.error.step === "verify_otp" ? 502 : 500;
    return jsonResponse(req, sessionResult.error, status);
  }

  return jsonResponse(req, {
    ok: true,
    local_user_id: localUserId,
    codevertex_user_id: codevertexUserId,
    email,
    has_session: true,
    access_token: sessionResult.access_token,
    refresh_token: sessionResult.refresh_token,
  });
});
