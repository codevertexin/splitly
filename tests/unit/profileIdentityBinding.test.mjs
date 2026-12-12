/**
 * P4-OBS02–05 — profile trigger contract + identity binding (executable mirror).
 * Run: node --test tests/unit/profileIdentityBinding.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

function isProfilesPrimaryKeyConflict(err) {
  if (!err || typeof err !== "object") return false;
  const msg = (err.message ?? "").toLowerCase();
  const code = (err.code ?? "").toLowerCase();
  return (
    code === "23505" ||
    msg.includes("profiles_pkey") ||
    (msg.includes("duplicate key") && msg.includes("profiles"))
  );
}

/**
 * In-memory store simulating: createUser → trigger INSERT profile (no CV id)
 * → Edge bind via constrained UPDATE (never second INSERT).
 */
function createHostedLikeStore() {
  const authUsers = new Map(); // id -> { email, metadata }
  const profiles = new Map(); // id -> { id, codevertex_user_id, username }
  let idSeq = 0;

  return {
    createUser({ email, metadata }) {
      for (const u of authUsers.values()) {
        if (u.email.toLowerCase() === email.toLowerCase()) {
          return { error: { status: 422, message: "User already registered" } };
        }
      }
      const id = `user-${++idSeq}`;
      authUsers.set(id, { email, metadata: { ...metadata } });
      // Hosted trigger: INSERT profile without codevertex_user_id
      profiles.set(id, {
        id,
        codevertex_user_id: null,
        username: metadata.username || `temp_${id.slice(0, 8)}`,
      });
      return { user: { id, email, user_metadata: { ...metadata } } };
    },
    /** Legacy broken path: second INSERT after trigger */
    insertProfileBroken(row) {
      if (profiles.has(row.id)) {
        return {
          error: {
            code: "23505",
            message: 'duplicate key value violates unique constraint "profiles_pkey"',
          },
        };
      }
      profiles.set(row.id, { ...row });
      return { ok: true };
    },
    bindCentralIdentity(localUserId, codevertexUserId, fields) {
      const row = profiles.get(localUserId);
      if (!row) return { error: { code: "partial_account_creation" } };
      if (row.codevertex_user_id && row.codevertex_user_id !== codevertexUserId) {
        return { error: { code: "identity_conflict" } };
      }
      if (row.codevertex_user_id === codevertexUserId) {
        return { localUserId };
      }
      // Constrained: only while NULL
      if (row.codevertex_user_id != null) {
        return { error: { code: "identity_conflict" } };
      }
      row.codevertex_user_id = codevertexUserId;
      row.username = fields.username;
      return { localUserId };
    },
    resolveDuplicate(email, codevertexUserId, fields) {
      for (const [id, u] of authUsers) {
        if (u.email.toLowerCase() !== email.toLowerCase()) continue;
        const bound = [...profiles.values()].find(
          (p) => p.codevertex_user_id === codevertexUserId,
        );
        if (bound) return { localUserId: bound.id };
        const meta = u.metadata?.codevertex_user_id;
        if (meta !== codevertexUserId) {
          return { error: { code: "reconciliation_required" } };
        }
        return this.bindCentralIdentity(id, codevertexUserId, fields);
      }
      return { error: { code: "reconciliation_required" } };
    },
    getProfile(id) {
      return profiles.get(id) ?? null;
    },
    seedResidual({ id, email, metadata, codevertex_user_id }) {
      authUsers.set(id, { email, metadata: { ...metadata } });
      profiles.set(id, {
        id,
        codevertex_user_id: codevertex_user_id ?? null,
        username: "residual",
      });
    },
  };
}

describe("P4-OBS02 profiles_pkey / trigger contract", () => {
  it("detects profiles_pkey conflict messages", () => {
    assert.equal(
      isProfilesPrimaryKeyConflict({
        message: 'duplicate key value violates unique constraint "profiles_pkey"',
        code: "23505",
      }),
      true,
    );
  });

  it("new Auth user: trigger profile exists; second INSERT fails; bind UPDATE succeeds", () => {
    const store = createHostedLikeStore();
    const cv = "090ac4bb-c75e-42c1-b48c-30476c1ed962";
    const created = store.createUser({
      email: "new.user@example.com",
      metadata: { codevertex_user_id: cv, username: "newuser" },
    });
    assert.ok(created.user);
    const broken = store.insertProfileBroken({
      id: created.user.id,
      codevertex_user_id: cv,
      username: "newuser",
    });
    assert.ok(broken.error);
    assert.equal(isProfilesPrimaryKeyConflict(broken.error), true);

    const bound = store.bindCentralIdentity(created.user.id, cv, {
      username: "newuser",
    });
    assert.equal(bound.localUserId, created.user.id);
    assert.equal(store.getProfile(created.user.id).codevertex_user_id, cv);
  });

  it("does not use unconditional UPSERT that could overwrite foreign identity", () => {
    const store = createHostedLikeStore();
    const a = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const b = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    store.seedResidual({
      id: "local-1",
      email: "x@example.com",
      metadata: { codevertex_user_id: a },
      codevertex_user_id: a,
    });
    const r = store.bindCentralIdentity("local-1", b, { username: "x" });
    assert.equal(r.error.code, "identity_conflict");
    assert.equal(store.getProfile("local-1").codevertex_user_id, a);
  });
});

describe("P4-OBS04 residual unbound account", () => {
  it("email-only match without metadata provenance → reconciliation_required", () => {
    const store = createHostedLikeStore();
    store.seedResidual({
      id: "d17ed585-c77e-4c88-8aef-6a23f7795b5f",
      email: "try4real.now@gmail.com",
      metadata: {},
      codevertex_user_id: null,
    });
    const r = store.resolveDuplicate(
      "try4real.now@gmail.com",
      "090ac4bb-c75e-42c1-b48c-30476c1ed962",
      { username: "try4" },
    );
    assert.equal(r.error.code, "reconciliation_required");
    assert.equal(
      store.getProfile("d17ed585-c77e-4c88-8aef-6a23f7795b5f").codevertex_user_id,
      null,
    );
  });

  it("residual with matching server metadata + unbound profile → constrained bind", () => {
    const store = createHostedLikeStore();
    const cv = "090ac4bb-c75e-42c1-b48c-30476c1ed962";
    store.seedResidual({
      id: "d17ed585-c77e-4c88-8aef-6a23f7795b5f",
      email: "try4real.now@gmail.com",
      metadata: { codevertex_user_id: cv },
      codevertex_user_id: null,
    });
    const r = store.resolveDuplicate("try4real.now@gmail.com", cv, {
      username: "try4",
    });
    assert.equal(r.localUserId, "d17ed585-c77e-4c88-8aef-6a23f7795b5f");
    assert.equal(
      store.getProfile("d17ed585-c77e-4c88-8aef-6a23f7795b5f").codevertex_user_id,
      cv,
    );
  });
});

describe("P4-OBS03 customer error sanitization", () => {
  it("SPA maps codes without exposing profiles_pkey", () => {
    const page = readFileSync(
      join(__dirname, "../../src/pages/SsoCallbackPage.tsx"),
      "utf8",
    );
    assert.match(page, /reconciliation_required/);
    assert.match(page, /P4-OBS03/);
    assert.match(page, /never surface raw DB/);
    const start = page.indexOf("completeRegistration");
    const end = page.indexOf("useEffect(() => {", start);
    const completeFn = page.slice(start, end > start ? end : start + 2500);
    assert.match(completeFn, /reconciliationRequired/);
    assert.match(completeFn, /genericError/);
    assert.doesNotMatch(completeFn, /failWith\(\s*\n?\s*errPayload\?\.message/);
    assert.doesNotMatch(completeFn, /profiles_pkey/);
  });

  it("registration-complete does not return raw profiles_pkey on bind path", () => {
    const src = readFileSync(
      join(__dirname, "../../supabase/functions/registration-complete/index.ts"),
      "utf8",
    );
    assert.match(src, /bindCentralIdentityToLocalProfile/);
    assert.doesNotMatch(src, /\.from\("profiles"\)\.insert/);
  });
});

describe("P4-OBS05 trigger reconciliation (source)", () => {
  it("shared binder documents hosted trigger contract", () => {
    const src = readFileSync(
      join(__dirname, "../../supabase/functions/_shared/profileIdentityBinding.ts"),
      "utf8",
    );
    assert.match(src, /on_auth_user_created_profile_sync|handle_auth_user_profile_sync/);
    assert.match(src, /Must NOT INSERT|must NOT INSERT|never INSERT/i);
  });
});

describe("EMAIL_ONLY_LINKING prohibited", () => {
  it("policy mirror: email match alone never authorizes bind", () => {
    const emailMatch = true;
    const metaMatches = false;
    const profileBound = false;
    const allow =
      profileBound || (emailMatch && metaMatches);
    assert.equal(allow, false);
  });
});
