/**
 * Non-secret SSO duplicate-processing markers.
 * Never store the raw ticket; use SHA-256 hex digest as key suffix.
 */

export const SSO_TICKET_DONE_PREFIX = 'splitly_sso_ticket_done:';

function bytesToHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 hex of ticket material for sessionStorage key (not reversible for practical use). */
export async function hashTicketForMarker(ticket: string): Promise<string> {
  const data = new TextEncoder().encode(ticket);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(digest);
}

export async function ssoTicketDoneKey(ticket: string): Promise<string> {
  const digest = await hashTicketForMarker(ticket);
  return `${SSO_TICKET_DONE_PREFIX}${digest}`;
}

export async function wasTicketConsumed(ticket: string): Promise<boolean> {
  try {
    const key = await ssoTicketDoneKey(ticket);
    return sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

export async function markTicketConsumed(ticket: string): Promise<void> {
  try {
    const key = await ssoTicketDoneKey(ticket);
    sessionStorage.setItem(key, '1');
  } catch {
    /* ignore */
  }
}
