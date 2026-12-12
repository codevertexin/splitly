/**
 * Profile materialization + central identity binding for Splitly registration.
 *
 * Hosted contract (zgxfwwalgrebytwranal):
 *   auth.users INSERT → on_auth_user_created_profile_sync → handle_auth_user_profile_sync()
 *   creates public.profiles(id=new.id, username, preferred_language) WITHOUT codevertex_user_id.
 *
 * Edge must NOT INSERT a second profile row. Bind via constrained UPDATE only.
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export type ErrorBody = {
  ok: false;
  step: string;
  code: string;
  message: string;
};

export type ProfileFields = {
  username: string;
  full_name: string | null;
  avatar_url: string | null;
  preferred_language: string;
  default_currency: string;
  timezone: string;
};

type ProfileRow = {
  id: string;
  codevertex_user_id: string | null;
};

function customerSafe(
  step: string,
  code: string,
  message: string,
): ErrorBody {
  return { ok: false, step, code, message };
}

/** Detect profiles_pkey / unique violations without exposing SQL to callers' UI. */
export function isProfilesPrimaryKeyConflict(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { message?: string; code?: string };
  const msg = (e.message ?? "").toLowerCase();
  const code = (e.code ?? "").toLowerCase();
  return (
    code === "23505" ||
    msg.includes("profiles_pkey") ||
    (msg.includes("duplicate key") && msg.includes("profiles"))
  );
}

async function readProfileById(
  admin: SupabaseClient,
  localUserId: string,
): Promise<{ row: ProfileRow | null } | { error: ErrorBody }> {
  const { data, error } = await admin
    .from("profiles")
    .select("id, codevertex_user_id")
    .eq("id", localUserId)
    .maybeSingle();
  if (error) {
    return {
      error: customerSafe(
        "find_profile",
        "registration_temporarily_unavailable",
        "Could not verify Splitly account state",
      ),
    };
  }
  return {
    row: data
      ? {
          id: data.id as string,
          codevertex_user_id:
            typeof data.codevertex_user_id === "string"
              ? data.codevertex_user_id
              : data.codevertex_user_id
              ? String(data.codevertex_user_id)
              : null,
        }
      : null,
  };
}

/**
 * Wait briefly for AFTER INSERT trigger to materialize the profile.
 * Does not INSERT. Contained failure if profile never appears.
 */
export async function awaitTriggerMaterializedProfile(
  admin: SupabaseClient,
  localUserId: string,
  attempts = 8,
  delayMs = 40,
): Promise<{ row: ProfileRow } | { error: ErrorBody }> {
  for (let i = 0; i < attempts; i++) {
    const got = await readProfileById(admin, localUserId);
    if ("error" in got) return got;
    if (got.row) return { row: got.row };
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return {
    error: customerSafe(
      "create_profile",
      "partial_account_creation",
      "Splitly account could not be completed; restart Create Account",
    ),
  };
}

/**
 * Bind verified central identity onto the local profile for localUserId.
 * Constraints:
 * - Profile id must equal authorized local Auth user id.
 * - Never overwrite a different codevertex_user_id.
 * - Never INSERT a new profiles row (trigger owns materialization).
 * - Never trust client-supplied local ids (caller must pass Auth Admin result).
 */
export async function bindCentralIdentityToLocalProfile(
  admin: SupabaseClient,
  localUserId: string,
  codevertexUserId: string,
  profileFields: ProfileFields,
): Promise<{ localUserId: string } | { error: ErrorBody }> {
  const awaited = await awaitTriggerMaterializedProfile(admin, localUserId);
  if ("error" in awaited) return awaited;
  const row = awaited.row;

  if (row.id !== localUserId) {
    return {
      error: customerSafe(
        "identity_binding",
        "identity_conflict",
        "Splitly account identity mismatch",
      ),
    };
  }

  const existingCv = row.codevertex_user_id?.trim() || null;
  if (existingCv && existingCv !== codevertexUserId) {
    return {
      error: customerSafe(
        "identity_binding",
        "identity_conflict",
        "This Splitly account is linked to a different identity",
      ),
    };
  }

  if (existingCv === codevertexUserId) {
    // Already bound — optional non-destructive enrichment (do not clear CV id).
    await admin
      .from("profiles")
      .update({
        username: profileFields.username,
        full_name: profileFields.full_name,
        avatar_url: profileFields.avatar_url,
        preferred_language: profileFields.preferred_language,
        default_currency: profileFields.default_currency,
        timezone: profileFields.timezone,
      })
      .eq("id", localUserId)
      .eq("codevertex_user_id", codevertexUserId);
    return { localUserId };
  }

  // Unbound trigger profile: set binding only while still NULL.
  const { data: updated, error: updateError } = await admin
    .from("profiles")
    .update({
      codevertex_user_id: codevertexUserId,
      username: profileFields.username,
      full_name: profileFields.full_name,
      avatar_url: profileFields.avatar_url,
      preferred_language: profileFields.preferred_language,
      default_currency: profileFields.default_currency,
      timezone: profileFields.timezone,
    })
    .eq("id", localUserId)
    .is("codevertex_user_id", null)
    .select("id, codevertex_user_id")
    .maybeSingle();

  if (updateError) {
    return {
      error: customerSafe(
        "identity_binding",
        "registration_temporarily_unavailable",
        "Could not complete Splitly account binding",
      ),
    };
  }

  if (updated?.id && updated.codevertex_user_id === codevertexUserId) {
    return { localUserId };
  }

  // Race: another writer bound concurrently — re-read.
  const again = await readProfileById(admin, localUserId);
  if ("error" in again) return again;
  if (again.row?.codevertex_user_id === codevertexUserId) {
    return { localUserId };
  }
  if (
    again.row?.codevertex_user_id &&
    again.row.codevertex_user_id !== codevertexUserId
  ) {
    return {
      error: customerSafe(
        "identity_binding",
        "identity_conflict",
        "This Splitly account is linked to a different identity",
      ),
    };
  }

  return {
    error: customerSafe(
      "identity_binding",
      "partial_account_creation",
      "Splitly account could not be completed; restart Create Account",
    ),
  };
}

/**
 * ADP-R01: never link by email alone.
 * Reliable provenance for residual accounts:
 * - profile already bound to this codevertex_user_id, OR
 * - auth user_metadata.codevertex_user_id matches the grant (server-set from a prior
 *   authorized createUser) AND profile is unbound → constrained bind.
 */
export async function resolveDuplicateAuthUserWithoutUnsafeLink(
  admin: SupabaseClient,
  codevertexUserId: string,
  email: string,
  profileFields: ProfileFields,
): Promise<{ localUserId: string } | { error: ErrorBody }> {
  const { data: bound, error: boundErr } = await admin
    .from("profiles")
    .select("id")
    .eq("codevertex_user_id", codevertexUserId)
    .maybeSingle();
  if (boundErr) {
    return {
      error: customerSafe(
        "identity_reconciliation",
        "registration_temporarily_unavailable",
        "Could not verify Splitly account state",
      ),
    };
  }
  if (bound?.id) {
    return { localUserId: bound.id as string };
  }

  const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email,
  });
  if (linkError || !linkData?.user?.id) {
    return {
      error: customerSafe(
        "identity_reconciliation",
        "reconciliation_required",
        "An existing Splitly account needs secure reconciliation before continuing",
      ),
    };
  }

  const authUser = linkData.user;
  const metaCv = (
    authUser.user_metadata as { codevertex_user_id?: unknown } | null | undefined
  )?.codevertex_user_id;
  const metaMatches =
    typeof metaCv === "string" && metaCv.trim() === codevertexUserId;

  if (!metaMatches) {
    // Exact email match without reliable server provenance → fail closed.
    return {
      error: customerSafe(
        "identity_reconciliation",
        "reconciliation_required",
        "An existing Splitly account needs secure reconciliation before continuing",
      ),
    };
  }

  return bindCentralIdentityToLocalProfile(
    admin,
    authUser.id,
    codevertexUserId,
    profileFields,
  );
}
