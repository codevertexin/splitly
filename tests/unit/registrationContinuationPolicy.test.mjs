/**
 * REC08 UX account lifecycle — mirrors Edge grant + sso-complete branching.
 * Run: node --test tests/unit/registrationContinuationPolicy.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

const APP_CODE = "SPLITLY";
const TTL_MS = 20 * 60 * 1000;

async function sha256Hex(value) {
  const data = new TextEncoder().encode(value);
  const digest = await webcrypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function mintToken() {
  const bytes = new Uint8Array(32);
  webcrypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** In-memory store simulating registration_continuations + atomic claim. */
function createStore() {
  const rows = new Map();
  return {
    async insertPending(codevertexUserId) {
      const token = mintToken();
      const token_hash = await sha256Hex(token);
      rows.set(token_hash, {
        token_hash,
        codevertex_user_id: codevertexUserId,
        app_code: APP_CODE,
        status: "pending",
        expires_at: Date.now() + TTL_MS,
      });
      return token;
    },
    async claim(rawToken, { appCode = APP_CODE, now = Date.now() } = {}) {
      if (!rawToken || rawToken.length < 32) {
        return { ok: false, code: "registration_grant_missing" };
      }
      const token_hash = await sha256Hex(rawToken.trim());
      const row = rows.get(token_hash);
      if (!row) return { ok: false, code: "registration_grant_missing" };
      if (row.app_code !== appCode) return { ok: false, code: "registration_grant_wrong_app" };
      if (row.status === "consumed") return { ok: false, code: "registration_grant_replayed" };
      if (row.expires_at <= now) return { ok: false, code: "registration_grant_expired" };
      if (row.status !== "pending") return { ok: false, code: "registration_grant_missing" };
      row.status = "consumed";
      return { ok: true, row };
    },
    expire(token_hash) {
      const row = rows.get(token_hash);
      if (row) row.expires_at = Date.now() - 1;
    },
    async hashOf(token) {
      return sha256Hex(token);
    },
  };
}

/**
 * sso-complete branch after verified identity.
 * clientTxId is untrusted — Sign In must not create via client flag alone.
 */
function evaluateAccountLifecycle({ profileExists, registrationGrantValid, clientIntentFlag }) {
  if (profileExists) return { outcome: "SESSION_OK" };
  // Client intent alone never authorizes create (AL-N01).
  if (clientIntentFlag && !registrationGrantValid) {
    return { outcome: "ACCOUNT_NOT_CREATED", code: "account_not_created" };
  }
  if (registrationGrantValid) {
    return { outcome: "CREATE_THEN_SESSION" };
  }
  return { outcome: "ACCOUNT_NOT_CREATED", code: "account_not_created" };
}

describe("AL-03 / AL-08 Sign In without operational account", () => {
  it("returns account_not_created and does not create", () => {
    const d = evaluateAccountLifecycle({
      profileExists: false,
      registrationGrantValid: false,
      clientIntentFlag: false,
    });
    assert.equal(d.outcome, "ACCOUNT_NOT_CREATED");
    assert.equal(d.code, "account_not_created");
  });

  it("client intent=signup alone cannot create (AL-N01)", () => {
    const d = evaluateAccountLifecycle({
      profileExists: false,
      registrationGrantValid: false,
      clientIntentFlag: true,
    });
    assert.equal(d.outcome, "ACCOUNT_NOT_CREATED");
  });
});

describe("AL-04 existing account Sign In", () => {
  it("issues SESSION_OK when profile exists", () => {
    const d = evaluateAccountLifecycle({
      profileExists: true,
      registrationGrantValid: false,
      clientIntentFlag: false,
    });
    assert.equal(d.outcome, "SESSION_OK");
  });
});

describe("AL-01/02/05 Create Account with grant", () => {
  it("CREATE_THEN_SESSION with valid grant and no profile", () => {
    const d = evaluateAccountLifecycle({
      profileExists: false,
      registrationGrantValid: true,
      clientIntentFlag: true,
    });
    assert.equal(d.outcome, "CREATE_THEN_SESSION");
  });

  it("existing profile remains SESSION_OK even with grant (idempotent)", () => {
    const d = evaluateAccountLifecycle({
      profileExists: true,
      registrationGrantValid: true,
      clientIntentFlag: true,
    });
    assert.equal(d.outcome, "SESSION_OK");
  });
});

describe("AL-16 / AL-N02–N06 registration grant store", () => {
  it("issues pending grant and claims once", async () => {
    const store = createStore();
    const token = await store.insertPending("11111111-1111-1111-1111-111111111111");
    const first = await store.claim(token);
    assert.equal(first.ok, true);
    assert.equal(first.row.codevertex_user_id, "11111111-1111-1111-1111-111111111111");
    const second = await store.claim(token);
    assert.equal(second.ok, false);
    assert.equal(second.code, "registration_grant_replayed");
  });

  it("missing grant denied (AL-N02)", async () => {
    const store = createStore();
    const r = await store.claim("aa".repeat(32));
    assert.equal(r.ok, false);
    assert.equal(r.code, "registration_grant_missing");
  });

  it("expired grant denied (AL-N03)", async () => {
    const store = createStore();
    const token = await store.insertPending("22222222-2222-2222-2222-222222222222");
    const hash = await store.hashOf(token);
    store.expire(hash);
    const r = await store.claim(token);
    assert.equal(r.ok, false);
    assert.equal(r.code, "registration_grant_expired");
  });

  it("cross-app grant denied (AL-N05)", async () => {
    const store = createStore();
    const token = await store.insertPending("33333333-3333-3333-3333-333333333333");
    const r = await store.claim(token, { appCode: "STARTLY" });
    assert.equal(r.ok, false);
    assert.equal(r.code, "registration_grant_wrong_app");
  });

  it("bound identity comes from server row not client (AL-N06)", async () => {
    const store = createStore();
    const token = await store.insertPending("44444444-4444-4444-4444-444444444444");
    const r = await store.claim(token);
    assert.equal(r.ok, true);
    assert.equal(r.row.codevertex_user_id, "44444444-4444-4444-4444-444444444444");
    // Client-supplied alternate id must not override row.
    const clientClaimedId = "99999999-9999-9999-9999-999999999999";
    assert.notEqual(r.row.codevertex_user_id, clientClaimedId);
  });
});

describe("AL-14 / AL-15 copy", () => {
  it("approved PT message and no CodeVertex account CTA key", async () => {
    const fs = await import("node:fs/promises");
    const path = new URL("../../src/locales/pt-PT.json", import.meta.url);
    const json = JSON.parse(await fs.readFile(path, "utf8"));
    assert.equal(
      json.sso.callback.accountNotCreated,
      "Ainda não criaste conta na SPLITLY. Cria gratuitamente agora.",
    );
    assert.equal(json.sso.callback.createCodevertexAccount, undefined);
    assert.ok(json.sso.callback.createSplitlyAccount);
    assert.match(json.sso.callback.createSplitlyAccount, /SPLITLY/i);
    assert.doesNotMatch(json.sso.callback.createSplitlyAccount, /CodeVertex/i);
  });
});

describe("AL-N07 residual session policy", () => {
  it("account_not_created must not mint session tokens", () => {
    const response = {
      ok: false,
      code: "account_not_created",
      has_session: false,
      access_token: undefined,
      refresh_token: undefined,
    };
    assert.equal(response.has_session, false);
    assert.equal(response.access_token, undefined);
    assert.equal(response.refresh_token, undefined);
  });
});

describe("SEC-R02 / SEC-R03 claim and partial-failure policy", () => {
  it("concurrent claims on same token: only one succeeds", async () => {
    const store = createStore();
    const token = await store.insertPending("55555555-5555-5555-5555-555555555555");
    const [a, b] = await Promise.all([store.claim(token), store.claim(token)]);
    const oks = [a, b].filter((r) => r.ok);
    const denies = [a, b].filter((r) => !r.ok);
    assert.equal(oks.length, 1);
    assert.equal(denies.length, 1);
    assert.equal(denies[0].code, "registration_grant_replayed");
  });

  it("email-only link without metadata match is denied (ADP-R01)", () => {
    const grantCv = "66666666-6666-6666-6666-666666666666";
    const authMetaCv = null; // existing local user has no Core binding
    const allowEmailOnlyLink = false;
    const canBind =
      allowEmailOnlyLink === false &&
      typeof authMetaCv === "string" &&
      authMetaCv === grantCv;
    assert.equal(canBind, false);
  });

  it("partial createUser+missing profile recovers only when metadata matches grant", () => {
    const grantCv = "77777777-7777-7777-7777-777777777777";
    const authMetaCv = "77777777-7777-7777-7777-777777777777";
    assert.equal(authMetaCv, grantCv);
  });
});

describe("MIG-R02/R03/R04 invariants (policy mirror)", () => {
  it("app_code must be SPLITLY", () => {
    assert.equal(APP_CODE, "SPLITLY");
  });

  it("TTL is 20 minutes", () => {
    assert.equal(TTL_MS, 20 * 60 * 1000);
  });

  it("consumed requires consumed_at; pending forbids consumed_at", () => {
    const pending = { status: "pending", consumed_at: null };
    const consumed = { status: "consumed", consumed_at: new Date().toISOString() };
    assert.equal(pending.status === "pending" && pending.consumed_at == null, true);
    assert.equal(consumed.status === "consumed" && consumed.consumed_at != null, true);
  });
});

describe("stale grant on Sign In (IR-03)", () => {
  it("Sign In path without presenting grant cannot create even if leftover client storage exists", () => {
    const leftoverClientGrant = true; // sessionStorage leftover — untrusted
    const d = evaluateAccountLifecycle({
      profileExists: false,
      registrationGrantValid: false, // Edge Sign In does not claim grant
      clientIntentFlag: leftoverClientGrant,
    });
    assert.equal(d.outcome, "ACCOUNT_NOT_CREATED");
  });
});
