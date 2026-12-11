-- Splitly-owned registration continuation store (REC08 UX account lifecycle).
-- LOCAL CANDIDATE ONLY — not applied by Cursor. Owner applies under separate authorization.
-- Target project: zgxfwwalgrebytwranal (Splitly). NEVER Auth Core.
-- Auth Core migrations 034/035 are unrelated and must not be used.
--
-- MIG-R01: Do not silently accept an incompatible pre-existing relation.
-- MIG-R02: Splitly-only application binding (app_code = 'SPLITLY').
-- MIG-R03: expires_at must be strictly later than created_at (TTL enforced at insert = 20m).
-- MIG-R04: pending ⇒ consumed_at IS NULL; consumed ⇒ consumed_at IS NOT NULL.
-- MIG-R05: Expired rows may be retained; usability is denied by claim predicates (status/expiry).
--          No automatic hosted cleanup. Never store raw tokens — token_hash only.
-- MIG-R06: RLS on; PUBLIC/anon/authenticated denied; service_role SELECT/INSERT/UPDATE only.

DO $$
DECLARE
  rel_oid oid;
  incompatible text;
BEGIN
  SELECT c.oid INTO rel_oid
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'registration_continuations'
    AND c.relkind = 'r';

  IF rel_oid IS NOT NULL THEN
    -- Require expected columns with compatible nullability / types (names only + NOT NULL flags).
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'registration_continuations'
        AND column_name = 'id' AND data_type = 'uuid' AND is_nullable = 'NO'
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'registration_continuations'
        AND column_name = 'token_hash' AND data_type = 'text' AND is_nullable = 'NO'
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'registration_continuations'
        AND column_name = 'codevertex_user_id' AND data_type = 'uuid' AND is_nullable = 'NO'
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'registration_continuations'
        AND column_name = 'app_code' AND data_type = 'text' AND is_nullable = 'NO'
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'registration_continuations'
        AND column_name = 'status' AND data_type = 'text' AND is_nullable = 'NO'
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'registration_continuations'
        AND column_name = 'created_at'
        AND data_type = 'timestamp with time zone' AND is_nullable = 'NO'
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'registration_continuations'
        AND column_name = 'expires_at'
        AND data_type = 'timestamp with time zone' AND is_nullable = 'NO'
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'registration_continuations'
        AND column_name = 'consumed_at'
        AND data_type = 'timestamp with time zone' AND is_nullable = 'YES'
    ) THEN
      RAISE EXCEPTION
        'MIG-R01: public.registration_continuations exists with incompatible columns; stop and reconcile manually (do not DROP automatically)';
    END IF;
  ELSE
    CREATE TABLE public.registration_continuations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      token_hash text NOT NULL,
      codevertex_user_id uuid NOT NULL,
      app_code text NOT NULL DEFAULT 'SPLITLY',
      status text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz NULL,
      CONSTRAINT registration_continuations_status_check
        CHECK (status IN ('pending', 'consumed', 'expired')),
      CONSTRAINT registration_continuations_token_hash_unique UNIQUE (token_hash),
      CONSTRAINT registration_continuations_app_code_splitly_check
        CHECK (app_code = 'SPLITLY'),
      CONSTRAINT registration_continuations_temporal_check
        CHECK (expires_at > created_at),
      CONSTRAINT registration_continuations_state_consistency_check
        CHECK (
          (status = 'pending' AND consumed_at IS NULL)
          OR (status = 'consumed' AND consumed_at IS NOT NULL)
          OR (status = 'expired' AND consumed_at IS NULL)
        )
    );
  END IF;
END $$;

-- Ensure constraints exist when table was pre-created with compatible columns only.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'registration_continuations_app_code_splitly_check'
  ) THEN
    ALTER TABLE public.registration_continuations
      ADD CONSTRAINT registration_continuations_app_code_splitly_check
      CHECK (app_code = 'SPLITLY');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'registration_continuations_temporal_check'
  ) THEN
    ALTER TABLE public.registration_continuations
      ADD CONSTRAINT registration_continuations_temporal_check
      CHECK (expires_at > created_at);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'registration_continuations_state_consistency_check'
  ) THEN
    ALTER TABLE public.registration_continuations
      ADD CONSTRAINT registration_continuations_state_consistency_check
      CHECK (
        (status = 'pending' AND consumed_at IS NULL)
        OR (status = 'consumed' AND consumed_at IS NOT NULL)
        OR (status = 'expired' AND consumed_at IS NULL)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'registration_continuations_status_check'
  ) THEN
    ALTER TABLE public.registration_continuations
      ADD CONSTRAINT registration_continuations_status_check
      CHECK (status IN ('pending', 'consumed', 'expired'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'registration_continuations_token_hash_unique'
  ) THEN
    ALTER TABLE public.registration_continuations
      ADD CONSTRAINT registration_continuations_token_hash_unique UNIQUE (token_hash);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS registration_continuations_cv_user_idx
  ON public.registration_continuations (codevertex_user_id);

CREATE INDEX IF NOT EXISTS registration_continuations_expires_idx
  ON public.registration_continuations (expires_at)
  WHERE status = 'pending';

ALTER TABLE public.registration_continuations ENABLE ROW LEVEL SECURITY;

-- MIG-R06: deny product roles; Edge uses service_role only. No PUBLIC policies.
REVOKE ALL ON TABLE public.registration_continuations FROM PUBLIC;
REVOKE ALL ON TABLE public.registration_continuations FROM anon;
REVOKE ALL ON TABLE public.registration_continuations FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.registration_continuations TO service_role;
-- Explicitly no DELETE / TRUNCATE / REFERENCES for routine service_role use.

COMMENT ON TABLE public.registration_continuations IS
  'Short-lived post-auth Create Account grants (hash-only, TTL 20m). Not a product session. Splitly-owned. Expired rows may be retained; claim always enforces expiry. No automatic cleanup authorized.';

COMMENT ON COLUMN public.registration_continuations.token_hash IS
  'SHA-256 hex of raw continuation token. Raw token must never be persisted.';

COMMENT ON COLUMN public.registration_continuations.app_code IS
  'Must be SPLITLY. Cross-application grants are rejected by CHECK and by Edge claim.';
