/**
 * Explicit Splitly Create Account after verified post-auth continuation.
 * Reconciles with hosted auth.users → profiles trigger (no second profiles INSERT).
 */
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { corsHeadersForRequest, preflightResponse } from "../_shared/cors.ts";
import { claimContinuation } from "../_shared/registrationContinuation.ts";
import {
  bindCentralIdentityToLocalProfile,
  resolveDuplicateAuthUserWithoutUnsafeLink,
  type ErrorBody,
  type ProfileFields,
} from "../_shared/profileIdentityBinding.ts";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const SSO_PLACEHOLDER_EMAIL_DOMAIN = "sso.codevertex.local";

function jsonResponse(req: Request, body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeadersForRequest(req),
      "Content-Type": "application/json",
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
  expectedLocalUserId: string,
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
        code: "registration_temporarily_unavailable",
        message: "Could not establish Splitly session",
      },
    };
  }
  const tokenHash = linkData?.properties?.hashed_token;
  if (!isNonEmptyString(tokenHash)) {
    return {
      error: {
        ok: false,
        step: "generate_link",
        code: "registration_temporarily_unavailable",
        message: "Could not establish Splitly session",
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
        code: "registration_temporarily_unavailable",
        message: "Could not establish Splitly session",
      },
    };
  }
  const accessToken = sessionData.session?.access_token;
  const refreshToken = sessionData.session?.refresh_token;
  const sessionUserId = sessionData.session?.user?.id;
  if (!accessToken || !refreshToken || !sessionUserId) {
    return {
      error: {
        ok: false,
        step: "verify_otp",
        code: "registration_temporarily_unavailable",
        message: "Could not establish Splitly session",
      },
    };
  }
  if (sessionUserId !== expectedLocalUserId) {
    return {
      error: {
        ok: false,
        step: "verify_otp",
        code: "identity_conflict",
        message: "Splitly session identity mismatch",
      },
    };
  }
  return { access_token: accessToken, refresh_token: refreshToken };
}

function statusForCode(code: string): number {
  switch (code) {
    case "reconciliation_required":
    case "identity_conflict":
      return 409;
    case "registration_grant_missing":
    case "registration_grant_expired":
    case "registration_grant_replayed":
    case "registration_grant_wrong_app":
      return 403;
    case "partial_account_creation":
    case "registration_temporarily_unavailable":
      return 500;
    default:
      return 400;
  }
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
    return fail(
      req,
      "env",
      "registration_temporarily_unavailable",
      "Registration is temporarily unavailable",
      500,
    );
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
    const code =
      claim.code === "db_error"
        ? "registration_temporarily_unavailable"
        : claim.code;
    const message =
      claim.code === "db_error"
        ? "Registration is temporarily unavailable"
        : claim.message;
    return fail(req, "registration_grant", code, message, status);
  }

  const codevertexUserId = claim.row.codevertex_user_id;

  // Idempotent: profile already bound to this Core id → mint session only.
  const { data: existingProfile, error: findError } = await admin
    .from("profiles")
    .select("id")
    .eq("codevertex_user_id", codevertexUserId)
    .maybeSingle();

  if (findError) {
    return fail(
      req,
      "find_profile",
      "registration_temporarily_unavailable",
      "Could not verify Splitly account state",
      500,
    );
  }

  const email = resolveEmail(
    typeof body.email === "string" ? body.email : null,
    codevertexUserId,
  );

  const profileFields: ProfileFields = {
    username: deriveSafeUsername(
      typeof body.username === "string" ? body.username : null,
      codevertexUserId,
      email,
    ),
    full_name: typeof body.full_name === "string" ? body.full_name : null,
    avatar_url: typeof body.avatar_url === "string" ? body.avatar_url : null,
    preferred_language:
      typeof body.preferred_language === "string" ? body.preferred_language : "en",
    default_currency:
      typeof body.default_currency === "string" ? body.default_currency : "EUR",
    timezone: typeof body.timezone === "string" ? body.timezone : "UTC",
  };

  let localUserId: string;

  if (existingProfile?.id) {
    localUserId = existingProfile.id as string;
  } else {
    const { data: createdUser, error: createUserError } = await admin.auth.admin.createUser({
      email,
      email_confirm: true,
      user_metadata: {
        codevertex_user_id: codevertexUserId,
        full_name: profileFields.full_name,
        username: profileFields.username,
        preferred_language: profileFields.preferred_language,
      },
    });

    if (createUserError || !createdUser?.user) {
      if (createUserError && isDuplicateEmailCreateUserError(createUserError)) {
        const linkResult = await resolveDuplicateAuthUserWithoutUnsafeLink(
          admin,
          codevertexUserId,
          email,
          profileFields,
        );
        if ("error" in linkResult) {
          return jsonResponse(
            req,
            linkResult.error,
            statusForCode(linkResult.error.code),
          );
        }
        localUserId = linkResult.localUserId;
      } else {
        return fail(
          req,
          "create_auth_user",
          "registration_temporarily_unavailable",
          "Could not create Splitly account",
          500,
        );
      }
    } else {
      // Hosted trigger materializes profiles(id=auth.users.id). Bind CV id — never INSERT.
      localUserId = createdUser.user.id;
      const bindResult = await bindCentralIdentityToLocalProfile(
        admin,
        localUserId,
        codevertexUserId,
        profileFields,
      );
      if ("error" in bindResult) {
        return jsonResponse(
          req,
          bindResult.error,
          statusForCode(bindResult.error.code),
        );
      }
      localUserId = bindResult.localUserId;
    }
  }

  // Final binding verification before session issuance.
  const { data: verified, error: verifyErr } = await admin
    .from("profiles")
    .select("id, codevertex_user_id")
    .eq("id", localUserId)
    .maybeSingle();

  if (
    verifyErr ||
    !verified?.id ||
    verified.id !== localUserId ||
    verified.codevertex_user_id !== codevertexUserId
  ) {
    return fail(
      req,
      "identity_binding",
      "partial_account_creation",
      "Splitly account could not be completed; restart Create Account",
      500,
    );
  }

  const sessionResult = await createSessionViaMagicLink(
    admin,
    anon,
    email,
    localUserId,
  );
  if ("error" in sessionResult) {
    return jsonResponse(
      req,
      sessionResult.error,
      statusForCode(sessionResult.error.code),
    );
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
