/**
 * Client-side holder for post-auth Create Account continuation (not a product session).
 * Authoritative single-use enforcement is server-side.
 */

const STORAGE_KEY = 'splitly_registration_continuation_v1';

export type RegistrationContinuationPayload = {
  continuation_token: string;
  codevertex_user_id?: string;
  email?: string | null;
  full_name?: string | null;
  username?: string | null;
  preferred_language?: string | null;
  avatar_url?: string | null;
  timezone?: string | null;
  default_currency?: string | null;
};

export function storeRegistrationContinuation(
  payload: RegistrationContinuationPayload,
): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* ignore quota / private mode */
  }
}

export function readRegistrationContinuation(): RegistrationContinuationPayload | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as RegistrationContinuationPayload;
    if (!parsed?.continuation_token || typeof parsed.continuation_token !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearRegistrationContinuation(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
