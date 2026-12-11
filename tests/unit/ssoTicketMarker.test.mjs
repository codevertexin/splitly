/**
 * T-HYGIENE-NO-SECRET-STORAGE: done markers must not embed raw ticket.
 * Run: node --test tests/unit/ssoTicketMarker.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

const SSO_TICKET_DONE_PREFIX = "splitly_sso_ticket_done:";

async function hashTicketForMarker(ticket) {
  const data = new TextEncoder().encode(ticket);
  const digest = await webcrypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function ssoTicketDoneKey(ticket) {
  return `${SSO_TICKET_DONE_PREFIX}${await hashTicketForMarker(ticket)}`;
}

describe("SSO ticket done marker", () => {
  it("does not contain raw ticket", async () => {
    const ticket = "raw-secret-ticket-value-xyz";
    const key = await ssoTicketDoneKey(ticket);
    assert.ok(key.startsWith(SSO_TICKET_DONE_PREFIX));
    assert.equal(key.includes(ticket), false);
    assert.match(key.slice(SSO_TICKET_DONE_PREFIX.length), /^[a-f0-9]{64}$/);
  });

  it("is stable for same ticket", async () => {
    const a = await ssoTicketDoneKey("abc");
    const b = await ssoTicketDoneKey("abc");
    assert.equal(a, b);
  });
});
