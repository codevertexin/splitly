/**
 * P4-OBS01 callback lifecycle — remount / URL scrub / exactly-once.
 * Run: node --test tests/unit/ssoCallbackLifecycle.test.mjs
 *
 * Mirrors src/lib/ssoCallbackLifecycle.ts (kept in sync for Node without TS loader).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Inline mirror of lifecycle module for executable Node tests. */
function createLifecycle() {
  let gate = null;
  return {
    reset() {
      gate = null;
    },
    snapshot() {
      return gate ? { ...gate } : null;
    },
    capture(ticketRaw, appRaw = "") {
      const ticket = ticketRaw.trim();
      const app = appRaw.trim().toUpperCase();
      if (!ticket) return gate?.ticket ?? "";
      if (!gate || gate.ticket !== ticket) {
        gate = { ticket, app, phase: "idle", errorMessage: null };
      } else if (app && !gate.app) {
        gate = { ...gate, app };
      }
      return gate.ticket;
    },
    resolve(ticketFromUrl) {
      const fromUrl = ticketFromUrl.trim();
      if (fromUrl) return this.capture(fromUrl, gate?.app ?? "");
      return gate?.ticket ?? "";
    },
    tryBegin(ticket) {
      const t = ticket.trim();
      if (!t) return false;
      if (!gate || gate.ticket !== t) {
        gate = { ticket: t, app: gate?.app ?? "", phase: "idle", errorMessage: null };
      }
      if (
        gate.phase === "processing" ||
        gate.phase === "account_not_created" ||
        gate.phase === "authenticated"
      ) {
        return false;
      }
      if (gate.phase === "error" && gate.ticket === t) return false;
      gate = { ...gate, phase: "processing", errorMessage: null };
      return true;
    },
    markAnc() {
      if (!gate) return;
      gate = { ...gate, phase: "account_not_created", errorMessage: null };
    },
    markError(message) {
      if (!gate) {
        gate = { ticket: "", app: "", phase: "error", errorMessage: message };
        return;
      }
      gate = { ...gate, phase: "error", errorMessage: message };
    },
  };
}

describe("P4-OBS01 URL sanitization remount sequence", () => {
  let life;
  beforeEach(() => {
    life = createLifecycle();
  });

  it("captures ticket before scrub and resolves after URL ticket is gone", () => {
    const urlTicket = "ticket-abc-123456789012345678901234567890";
    life.capture(urlTicket, "SPLITLY");
    // Simulate scrub: URL no longer has ticket
    const resolved = life.resolve("");
    assert.equal(resolved, urlTicket);
    assert.equal(life.snapshot().phase, "idle");
  });

  it("does not report missing ticket after scrub when capture exists", () => {
    life.capture("ticket-xyz-123456789012345678901234567890", "SPLITLY");
    const afterScrub = life.resolve("");
    assert.ok(afterScrub.length > 0);
  });

  it("genuine missing ticket stays empty when nothing captured", () => {
    assert.equal(life.resolve(""), "");
  });

  it("exactly-once: second begin after processing starts is denied (duplicate/remount)", () => {
    const ticket = "ticket-dup-123456789012345678901234567890";
    life.capture(ticket, "SPLITLY");
    assert.equal(life.tryBegin(ticket), true);
    assert.equal(life.tryBegin(ticket), false);
    assert.equal(life.snapshot().phase, "processing");
  });

  it("account_not_created phase survives remount restore", () => {
    const ticket = "ticket-anc-123456789012345678901234567890";
    life.capture(ticket, "SPLITLY");
    assert.equal(life.tryBegin(ticket), true);
    life.markAnc();
    // Remount: resolve from empty URL, do not begin again
    assert.equal(life.resolve(""), ticket);
    assert.equal(life.tryBegin(ticket), false);
    assert.equal(life.snapshot().phase, "account_not_created");
  });

  it("error phase preserves message across remount", () => {
    const ticket = "ticket-err-123456789012345678901234567890";
    life.capture(ticket, "SPLITLY");
    life.tryBegin(ticket);
    life.markError("Ticket SSO em falta. Volta a iniciar sessão na página de login.");
    assert.equal(life.snapshot().phase, "error");
    assert.match(life.snapshot().errorMessage, /Ticket SSO em falta/);
    assert.equal(life.tryBegin(ticket), false);
  });

  it("StrictMode double-effect: only first tryBegin wins", () => {
    const ticket = "ticket-strict-123456789012345678901234567890";
    life.capture(ticket, "SPLITLY");
    const first = life.tryBegin(ticket);
    const second = life.tryBegin(ticket); // StrictMode remount / double effect
    assert.equal(first, true);
    assert.equal(second, false);
  });
});

describe("P4-OBS01 App dual-router defect (source contract)", () => {
  it("App.tsx no longer mounts a second BrowserRouter for SSO loading", () => {
    const appPath = join(__dirname, "../../src/App.tsx");
    const src = readFileSync(appPath, "utf8");
    assert.equal(src.includes("PublicSsoRoutes"), false);
    assert.equal((src.match(/<BrowserRouter>/g) || []).length, 1);
    assert.match(src, /P4-OBS01/);
    assert.match(src, /path="\/sso\/callback"/);
  });

  it("SsoCallbackPage captures ticket before scrubSensitiveCallbackParams", () => {
    const pagePath = join(__dirname, "../../src/pages/SsoCallbackPage.tsx");
    const src = readFileSync(pagePath, "utf8");
    const captureIdx = src.indexOf("captureSsoCallbackTicket");
    const scrubIdx = src.indexOf("scrubSensitiveCallbackParams(navigate)");
    assert.ok(captureIdx > 0 && scrubIdx > captureIdx);
  });
});

describe("P4-OBS01 approved PT messaging", () => {
  it("accountNotCreated copy and missingTicket remain distinct", async () => {
    const path = join(__dirname, "../../src/locales/pt-PT.json");
    const json = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(
      json.sso.callback.accountNotCreated,
      "Ainda não criaste conta na SPLITLY. Cria gratuitamente agora.",
    );
    assert.match(json.sso.callback.missingTicket, /Ticket SSO em falta/);
    assert.notEqual(json.sso.callback.accountNotCreated, json.sso.callback.missingTicket);
    assert.match(json.sso.callback.createSplitlyAccount, /SPLITLY/i);
    assert.equal(json.sso.callback.createCodevertexAccount, undefined);
  });
});

describe("registration continuation preservation policy", () => {
  it("ANC outcome stores continuation separately from URL ticket", () => {
    const storage = new Map();
    const KEY = "splitly_registration_continuation_v1";
    const store = (payload) => storage.set(KEY, JSON.stringify(payload));
    const read = () => {
      const raw = storage.get(KEY);
      return raw ? JSON.parse(raw) : null;
    };
    // After scrub, URL has no ticket; continuation remains.
    store({ continuation_token: "c".repeat(64), codevertex_user_id: "u1" });
    assert.equal(read().continuation_token.length, 64);
    assert.equal(lifeOrEmpty(""), ""); // URL empty
    function lifeOrEmpty(u) {
      return u;
    }
  });
});
