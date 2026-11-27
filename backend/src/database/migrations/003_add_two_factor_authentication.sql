BEGIN;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS two_factor_method VARCHAR(16) NOT NULL DEFAULT 'NONE'
    CONSTRAINT users_two_factor_method_check CHECK (two_factor_method IN ('NONE', 'EMAIL', 'TOTP'));

CREATE TABLE IF NOT EXISTS user_totp (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc TEXT NOT NULL,
  last_step BIGINT,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;
