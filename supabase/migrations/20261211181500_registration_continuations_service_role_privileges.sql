-- Splitly registration_continuations — MIG-R06 effective-privilege hardening.
-- SOURCE RECONCILIATION for CONTROLLED-DEPLOY-01B / EXEC02.
--
-- Hosted (zgxfwwalgrebytwranal): Owner already applied the equivalent REVOKE on
-- 2026-12-11 after observing default service_role privileges beyond SELECT/INSERT/UPDATE.
-- Do NOT replay that hosted REVOKE as a separate Owner action; this file records the
-- same postcondition for repository source-of-truth and for fresh environments.
--
-- Does NOT modify 20261211120000_registration_continuations.sql (already applied;
-- SHA-256 84d10af337b9e452f4431486b691d2fa03c904dc57e57ae9a4d5725845c46504 preserved).
-- NEVER target Auth Core. No DROP. No data mutation.

REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.registration_continuations
  FROM service_role;

-- Idempotent reaffirmation of intended model (MIG-R06).
REVOKE ALL ON TABLE public.registration_continuations FROM PUBLIC;
REVOKE ALL ON TABLE public.registration_continuations FROM anon;
REVOKE ALL ON TABLE public.registration_continuations FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.registration_continuations TO service_role;

COMMENT ON TABLE public.registration_continuations IS
  'Short-lived post-auth Create Account grants (hash-only, TTL 20m). Not a product session. Splitly-owned. service_role: SELECT/INSERT/UPDATE only (no DELETE/TRUNCATE/REFERENCES/TRIGGER).';
