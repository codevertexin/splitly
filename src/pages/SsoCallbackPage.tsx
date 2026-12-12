import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, Loader2 } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { APP_CODE } from '../lib/codevertexConfig';
import { getAuthLoginUrl, getAuthRegisterUrl } from '../lib/codevertexAuth';
import {
  clearStoredSsoReturnTo,
  DEFAULT_SSO_RETURN,
  resolveSafePostSsoDestination,
  SSO_CALLBACK_PATH,
} from '../lib/ssoReturnTo';
import { markTicketConsumed, wasTicketConsumed } from '../lib/ssoTicketMarker';
import { logoutFromSplitlyAndCore } from '../lib/logout';
import {
  clearRegistrationContinuation,
  readRegistrationContinuation,
  storeRegistrationContinuation,
} from '../lib/registrationContinuation';
import {
  captureSsoCallbackTicket,
  clearSsoCallbackLifecycle,
  getCapturedSsoCallbackApp,
  getSsoCallbackLifecycleSnapshot,
  markSsoCallbackAccountNotCreated,
  markSsoCallbackAuthenticated,
  markSsoCallbackError,
  resolveSsoCallbackTicket,
  tryBeginSsoCallbackProcessing,
} from '../lib/ssoCallbackLifecycle';
import { BrandLogo } from '../components/BrandLogo';

type SsoCompleteSuccess = {
  ok: true;
  access_token: string;
  refresh_token: string;
  local_user_id?: string;
  codevertex_user_id?: string;
  email?: string;
  has_session?: boolean;
};

type SsoCompleteError = {
  ok: false;
  step?: string;
  code?: string;
  message?: string;
  continuation_token?: string;
  codevertex_user_id?: string;
  email?: string | null;
  full_name?: string | null;
  username?: string | null;
  preferred_language?: string | null;
  avatar_url?: string | null;
  timezone?: string | null;
  default_currency?: string | null;
  has_session?: boolean;
};

type SsoCompleteResponse = SsoCompleteSuccess | SsoCompleteError;

async function resolveSsoCompletePayload(
  data: unknown,
  fnError: unknown,
): Promise<SsoCompleteResponse | null> {
  if (data && typeof data === 'object') {
    return data as SsoCompleteResponse;
  }
  if (fnError && typeof fnError === 'object' && 'context' in fnError) {
    const res = (fnError as { context?: Response }).context;
    if (res && typeof res.json === 'function') {
      try {
        return (await res.json()) as SsoCompleteResponse;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function logSsoCallback(resolvedReturnTo: string): void {
  if (!import.meta.env.DEV) return;
  console.debug('[SSO callback]', {
    pathname: window.location.pathname,
    resolvedReturnTo,
  });
}

/** Remove sensitive ticket/app query params without adding history entries. */
export function scrubSensitiveCallbackParams(
  navigate: ReturnType<typeof useNavigate>,
): void {
  const path = window.location.pathname || SSO_CALLBACK_PATH;
  const params = new URLSearchParams(window.location.search);
  const hadSensitive = params.has('ticket') || params.has('app');
  if (!hadSensitive) return;
  params.delete('ticket');
  params.delete('app');
  const search = params.toString();
  navigate({ pathname: path, search: search ? `?${search}` : '' }, { replace: true });
}

/**
 * If setSession left a different user than the prior legitimate session, scrub only
 * the local client session from the failed handoff (ADP-R02). Does not call central logout.
 */
async function scrubFailedHandoffSession(priorUserId: string | undefined): Promise<void> {
  try {
    const { data } = await supabase.auth.getSession();
    const currentId = data.session?.user?.id;
    if (!currentId) return;
    if (priorUserId && currentId === priorUserId) return;
    if (!priorUserId || currentId !== priorUserId) {
      await supabase.auth.signOut({ scope: 'local' });
    }
  } catch {
    /* ignore */
  }
}

/**
 * IR-05 / SEC-R04: account_not_created must not leave a prior unrelated operational session active.
 * Fail closed when a session remains after signOut + storage scrub.
 */
function scrubLocalAuthStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    for (const store of [localStorage, sessionStorage]) {
      const toRemove: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && /^sb-.*-auth-token$/i.test(k)) toRemove.push(k);
      }
      toRemove.forEach((k) => store.removeItem(k));
    }
  } catch {
    /* ignore */
  }
}

async function clearLocalOperationalSession(): Promise<{ isolated: boolean }> {
  try {
    await supabase.auth.signOut({ scope: 'local' });
  } catch {
    /* continue scrub */
  }
  scrubLocalAuthStorage();
  try {
    const { data } = await supabase.auth.getSession();
    if (data.session?.user?.id) {
      return { isolated: false };
    }
  } catch {
    return { isolated: false };
  }
  return { isolated: true };
}

function restoreUiFromLifecycle(
  t: (key: string) => string,
  setAccountNotCreated: (v: boolean) => void,
  setError: (v: string | null) => void,
): boolean {
  const snap = getSsoCallbackLifecycleSnapshot();
  if (snap?.phase === 'account_not_created') {
    setAccountNotCreated(true);
    setError(t('sso.callback.accountNotCreated'));
    return true;
  }
  if (snap?.phase === 'error' && snap.errorMessage) {
    setAccountNotCreated(false);
    setError(snap.errorMessage);
    return true;
  }
  // Remount after ANC success: continuation in sessionStorage, URL already scrubbed.
  const held = readRegistrationContinuation()?.continuation_token;
  if (held) {
    const phase = (snap?.phase ?? 'idle') as string;
    if (phase !== 'error' && phase !== 'authenticated') {
      setAccountNotCreated(true);
      setError(t('sso.callback.accountNotCreated'));
      markSsoCallbackAccountNotCreated();
      return true;
    }
  }
  return false;
}

export function SsoCallbackPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const [accountNotCreated, setAccountNotCreated] = useState(false);
  const [creatingAccount, setCreatingAccount] = useState(false);

  const navigateSafe = (resolvedReturnTo: string) => {
    logSsoCallback(resolvedReturnTo);
    navigate(resolvedReturnTo, { replace: true });
  };

  const failWith = (message: string) => {
    markSsoCallbackError(message);
    setAccountNotCreated(false);
    setError(message);
  };

  const completeRegistration = async () => {
    const held = readRegistrationContinuation();
    if (!held?.continuation_token) {
      failWith(t('sso.callback.registrationGrantMissing'));
      return;
    }
    setCreatingAccount(true);
    setError(null);
    try {
      const { data, error: fnError } = await supabase.functions.invoke(
        'registration-complete',
        {
          body: {
            continuation_token: held.continuation_token,
            email: held.email ?? undefined,
            full_name: held.full_name ?? undefined,
            username: held.username ?? undefined,
            preferred_language: held.preferred_language ?? undefined,
            avatar_url: held.avatar_url ?? undefined,
            timezone: held.timezone ?? undefined,
            default_currency: held.default_currency ?? undefined,
          },
        },
      );
      const payload = await resolveSsoCompletePayload(data, fnError);
      if (!payload || payload.ok !== true) {
        const errPayload = payload as SsoCompleteError | null;
        const code = errPayload?.code;
        // P4-OBS03: never surface raw DB/constraint messages to customers.
        if (code === 'registration_grant_expired') {
          failWith(t('sso.callback.registrationGrantExpired'));
        } else if (code === 'registration_grant_replayed' || code === 'registration_grant_missing') {
          failWith(t('sso.callback.registrationGrantMissing'));
        } else if (code === 'reconciliation_required') {
          failWith(t('sso.callback.reconciliationRequired'));
        } else if (code === 'identity_conflict') {
          failWith(t('sso.callback.identityConflict'));
        } else if (code === 'partial_account_creation') {
          failWith(t('sso.callback.partialAccountCreation'));
        } else if (code === 'registration_temporarily_unavailable') {
          failWith(t('sso.callback.registrationTemporarilyUnavailable'));
        } else {
          failWith(t('sso.callback.genericError'));
        }
        return;
      }
      const { error: sessionError } = await supabase.auth.setSession({
        access_token: payload.access_token,
        refresh_token: payload.refresh_token,
      });
      if (sessionError) {
        failWith(sessionError.message);
        return;
      }
      clearRegistrationContinuation();
      clearSsoCallbackLifecycle();
      clearStoredSsoReturnTo();
      markSsoCallbackAuthenticated();
      navigateSafe(resolveSafePostSsoDestination());
    } catch (err) {
      failWith(err instanceof Error ? err.message : t('sso.callback.genericError'));
    } finally {
      setCreatingAccount(false);
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ticketFromUrl = params.get('ticket')?.trim() ?? '';
    const appFromUrl = params.get('app')?.trim().toUpperCase() ?? '';
    const resolvedReturnTo = resolveSafePostSsoDestination();

    // Capture BEFORE URL sanitization so remounts still have the ticket.
    if (ticketFromUrl) {
      captureSsoCallbackTicket(ticketFromUrl, appFromUrl);
    }
    const ticket = resolveSsoCallbackTicket(ticketFromUrl);
    const app = appFromUrl || getCapturedSsoCallbackApp();

    scrubSensitiveCallbackParams(navigate);
    logSsoCallback(resolvedReturnTo);

    // Remount after in-flight/completed callback: restore UI, do not treat as missing ticket.
    if (restoreUiFromLifecycle(t, setAccountNotCreated, setError)) {
      return;
    }

    if (!ticket) {
      failWith(t('sso.callback.missingTicket'));
      return;
    }

    if (app && app !== APP_CODE) {
      failWith(t('sso.callback.invalidApp', { app }));
      return;
    }

    if (!tryBeginSsoCallbackProcessing(ticket)) {
      // Exactly-once: another mount already invoked sso-complete. Restore if possible.
      if (restoreUiFromLifecycle(t, setAccountNotCreated, setError)) {
        return;
      }
      // Still processing — keep spinner; outcome applied when phase updates via storage/poll.
      // Poll sessionStorage briefly for continuation written by the in-flight request.
      let cancelled = false;
      const timer = window.setInterval(() => {
        if (cancelled) return;
        if (restoreUiFromLifecycle(t, setAccountNotCreated, setError)) {
          window.clearInterval(timer);
        }
        const snap = getSsoCallbackLifecycleSnapshot();
        if (snap?.phase === 'authenticated') {
          window.clearInterval(timer);
        }
      }, 50);
      window.setTimeout(() => {
        window.clearInterval(timer);
      }, 15000);
      return () => {
        cancelled = true;
        window.clearInterval(timer);
      };
    }

    void (async () => {
      if (await wasTicketConsumed(ticket)) {
        clearStoredSsoReturnTo();
        // Duplicate browser navigation with same ticket: prefer safe destination if already done.
        const held = readRegistrationContinuation();
        if (held?.continuation_token) {
          markSsoCallbackAccountNotCreated();
          setAccountNotCreated(true);
          setError(t('sso.callback.accountNotCreated'));
          return;
        }
        clearSsoCallbackLifecycle();
        navigateSafe(resolvedReturnTo);
        return;
      }

      let priorUserId: string | undefined;
      try {
        const prior = await supabase.auth.getSession();
        priorUserId = prior.data.session?.user?.id;
      } catch {
        priorUserId = undefined;
      }

      try {
        const { data, error: fnError } = await supabase.functions.invoke('sso-complete', {
          body: { ticket },
        });

        const payload = await resolveSsoCompletePayload(data, fnError);

        if (
          payload &&
          payload.ok === false &&
          payload.code === 'account_not_created' &&
          typeof payload.continuation_token === 'string'
        ) {
          const isolation = await clearLocalOperationalSession();
          if (!isolation.isolated) {
            clearRegistrationContinuation();
            await markTicketConsumed(ticket);
            clearStoredSsoReturnTo();
            failWith(t('sso.callback.sessionIsolationFailed'));
            return;
          }
          storeRegistrationContinuation({
            continuation_token: payload.continuation_token,
            codevertex_user_id: payload.codevertex_user_id,
            email: payload.email,
            full_name: payload.full_name,
            username: payload.username,
            preferred_language: payload.preferred_language,
            avatar_url: payload.avatar_url,
            timezone: payload.timezone,
            default_currency: payload.default_currency,
          });
          await markTicketConsumed(ticket);
          clearStoredSsoReturnTo();
          markSsoCallbackAccountNotCreated();
          setAccountNotCreated(true);
          setError(t('sso.callback.accountNotCreated'));
          return;
        }

        if (!payload || payload.ok !== true) {
          const errPayload = payload as SsoCompleteError | null;
          const message =
            errPayload?.message ||
            (fnError instanceof Error ? fnError.message : null) ||
            t('sso.callback.genericError');
          await scrubFailedHandoffSession(priorUserId);
          failWith(message);
          return;
        }

        const { error: sessionError } = await supabase.auth.setSession({
          access_token: payload.access_token,
          refresh_token: payload.refresh_token,
        });

        if (sessionError) {
          await scrubFailedHandoffSession(priorUserId);
          failWith(sessionError.message);
          return;
        }

        if (payload.local_user_id) {
          const { data: after } = await supabase.auth.getSession();
          const afterId = after.session?.user?.id;
          if (afterId && afterId !== payload.local_user_id) {
            await scrubFailedHandoffSession(priorUserId);
            failWith(t('sso.callback.genericError'));
            return;
          }
        }

        clearRegistrationContinuation();
        await markTicketConsumed(ticket);
        clearStoredSsoReturnTo();
        markSsoCallbackAuthenticated();
        clearSsoCallbackLifecycle();
        navigateSafe(resolveSafePostSsoDestination());
      } catch (err) {
        await scrubFailedHandoffSession(priorUserId);
        failWith(err instanceof Error ? err.message : t('sso.callback.genericError'));
      }
    })();
    // Capture-once lifecycle: module gate handles remounts after URL scrub / App tree swap.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSignOutAndRetry = () => {
    clearRegistrationContinuation();
    clearSsoCallbackLifecycle();
    void logoutFromSplitlyAndCore();
  };

  const handleCreateSplitlyAccount = () => {
    if (accountNotCreated && readRegistrationContinuation()?.continuation_token) {
      void completeRegistration();
      return;
    }
    clearRegistrationContinuation();
    clearSsoCallbackLifecycle();
    clearStoredSsoReturnTo();
    window.location.href = getAuthRegisterUrl(DEFAULT_SSO_RETURN);
  };

  const handleBackToSignIn = () => {
    clearRegistrationContinuation();
    clearSsoCallbackLifecycle();
    window.location.href = getAuthLoginUrl(DEFAULT_SSO_RETURN);
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-4 py-10">
      <BrandLogo className="mb-8 h-16 w-auto max-w-[min(92vw,18rem)]" />
      {error ? (
        <div className="w-full max-w-md rounded-2xl border border-red-100 bg-white p-6 text-center shadow-sm">
          <AlertCircle className="mx-auto mb-3 h-10 w-10 text-red-500" />
          <h1 className="text-lg font-semibold text-slate-900">
            {accountNotCreated
              ? t('sso.callback.accountNotCreatedTitle')
              : t('sso.callback.errorTitle')}
          </h1>
          <p className="mt-2 text-sm text-slate-600">{error}</p>
          <div className="mt-6 flex flex-col gap-3">
            {accountNotCreated ? (
              <>
                <button
                  type="button"
                  disabled={creatingAccount}
                  onClick={handleCreateSplitlyAccount}
                  className="w-full rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
                >
                  {creatingAccount
                    ? t('sso.callback.creatingAccount')
                    : t('sso.callback.createSplitlyAccount')}
                </button>
                <button
                  type="button"
                  onClick={handleBackToSignIn}
                  className="w-full rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-800 hover:bg-slate-50"
                >
                  {t('sso.callback.backToLogin')}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={handleSignOutAndRetry}
                  className="w-full rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700"
                >
                  {t('sso.callback.signOutAndRetry')}
                </button>
                <button
                  type="button"
                  onClick={handleCreateSplitlyAccount}
                  className="w-full rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-800 hover:bg-slate-50"
                >
                  {t('sso.callback.createSplitlyAccount')}
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 text-slate-600">
          <Loader2 className="h-8 w-8 animate-spin text-blue-600" />
          <p className="text-sm">{t('sso.callback.signingIn')}</p>
        </div>
      )}
    </div>
  );
}
