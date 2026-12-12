/**
 * SSO callback lifecycle gate — survives SPA remounts (e.g. App loading→ready
 * swapping route trees) without keeping the ticket in the URL.
 *
 * Raw ticket is held only in module memory for the active page load.
 * Registration continuation remains in sessionStorage (existing helper).
 */

export type SsoCallbackPhase =
  | 'idle'
  | 'processing'
  | 'account_not_created'
  | 'error'
  | 'authenticated';

type GateState = {
  ticket: string;
  app: string;
  phase: SsoCallbackPhase;
  errorMessage: string | null;
};

let gate: GateState | null = null;

/** Test/reset helper — not for product UI. */
export function resetSsoCallbackLifecycleForTests(): void {
  gate = null;
}

export function getSsoCallbackLifecycleSnapshot(): Readonly<GateState> | null {
  return gate ? { ...gate } : null;
}

/**
 * Capture ticket from URL before sanitization. Idempotent for the same ticket.
 * A different ticket replaces the gate (new Auth Core redirect).
 */
export function captureSsoCallbackTicket(ticketRaw: string, appRaw = ''): string {
  const ticket = ticketRaw.trim();
  const app = appRaw.trim().toUpperCase();
  if (!ticket) {
    return gate?.ticket ?? '';
  }
  if (!gate || gate.ticket !== ticket) {
    gate = {
      ticket,
      app,
      phase: 'idle',
      errorMessage: null,
    };
  } else if (app && !gate.app) {
    gate = { ...gate, app };
  }
  return gate.ticket;
}

/** Ticket for processing: URL value or previously captured in-memory value. */
export function resolveSsoCallbackTicket(ticketFromUrl: string): string {
  const fromUrl = ticketFromUrl.trim();
  if (fromUrl) {
    return captureSsoCallbackTicket(fromUrl, gate?.app ?? '');
  }
  return gate?.ticket ?? '';
}

export function getCapturedSsoCallbackApp(): string {
  return gate?.app ?? '';
}

/**
 * Exactly-once processing across remounts.
 * @returns true if this instance should invoke sso-complete.
 */
export function tryBeginSsoCallbackProcessing(ticket: string): boolean {
  const t = ticket.trim();
  if (!t) return false;
  if (!gate || gate.ticket !== t) {
    gate = {
      ticket: t,
      app: gate?.app ?? '',
      phase: 'idle',
      errorMessage: null,
    };
  }
  if (gate.phase === 'processing' || gate.phase === 'account_not_created' || gate.phase === 'authenticated') {
    return false;
  }
  if (gate.phase === 'error' && gate.ticket === t) {
    // Allow explicit retry only via full navigation / reset — not silent remount.
    return false;
  }
  gate = { ...gate, phase: 'processing', errorMessage: null };
  return true;
}

export function markSsoCallbackAccountNotCreated(): void {
  if (!gate) return;
  gate = { ...gate, phase: 'account_not_created', errorMessage: null };
}

export function markSsoCallbackAuthenticated(): void {
  if (!gate) return;
  gate = { ...gate, phase: 'authenticated', errorMessage: null };
}

export function markSsoCallbackError(message: string): void {
  if (!gate) {
    gate = {
      ticket: '',
      app: '',
      phase: 'error',
      errorMessage: message,
    };
    return;
  }
  gate = { ...gate, phase: 'error', errorMessage: message };
}

export function clearSsoCallbackLifecycle(): void {
  gate = null;
}
