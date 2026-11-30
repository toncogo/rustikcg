-- Executado pelo entrypoint oficial do PostgreSQL apenas quando o volume é criado.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(100) NOT NULL,
  email VARCHAR(254) NOT NULL UNIQUE,
  cpf VARCHAR(11) NOT NULL CONSTRAINT users_cpf_format CHECK (cpf ~ '^[0-9]{11}$'),
  birth_date DATE NOT NULL,
  password_hash TEXT NOT NULL,
  password_changed_at TIMESTAMPTZ,
  phone VARCHAR(30) NOT NULL,
  city VARCHAR(100) NOT NULL,
  state CHAR(2) NOT NULL CHECK (state = UPPER(state)),
  address TEXT NOT NULL,
  profession VARCHAR(100) NOT NULL,
  avatar_url TEXT,
  role VARCHAR(16) NOT NULL DEFAULT 'USER'
    CHECK (role IN ('USER', 'ADMIN')),
  account_status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE'
    CONSTRAINT users_account_status_check CHECK (account_status IN ('ACTIVE', 'DISABLED', 'BLOCKED')),
  session_version INTEGER NOT NULL DEFAULT 0,
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  two_factor_method VARCHAR(16) NOT NULL DEFAULT 'NONE'
    CONSTRAINT users_two_factor_method_check CHECK (two_factor_method IN ('NONE', 'EMAIL', 'TOTP')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT users_email_lowercase CHECK (email = LOWER(email))
);

CREATE TABLE IF NOT EXISTS user_totp (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc TEXT NOT NULL,
  last_step BIGINT,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auth_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  type VARCHAR(32) NOT NULL
    CHECK (type IN ('EMAIL_VERIFICATION', 'LOGIN_OTP')),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  attempts SMALLINT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_email_changes (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    old_email VARCHAR(254) NOT NULL,
    new_email VARCHAR(254) NOT NULL,
    session_version INTEGER NOT NULL,
    method VARCHAR(8) NOT NULL CHECK (method IN ('EMAIL', 'TOTP')),
    totp_verified_at TIMESTAMPTZ,
    old_code_hash TEXT,
    new_code_hash TEXT,
    old_confirmed_at TIMESTAMPTZ,
    old_attempts SMALLINT NOT NULL DEFAULT 0 CHECK (old_attempts BETWEEN 0 AND 5),
    new_attempts SMALLINT NOT NULL DEFAULT 0 CHECK (new_attempts BETWEEN 0 AND 5),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS auth_tokens_user_id_idx
  ON auth_tokens (user_id);
CREATE INDEX IF NOT EXISTS auth_tokens_token_hash_idx
  ON auth_tokens (token_hash);
CREATE INDEX IF NOT EXISTS auth_tokens_user_type_active_idx
  ON auth_tokens (user_id, type, created_at DESC)
  WHERE used_at IS NULL;
CREATE INDEX IF NOT EXISTS auth_tokens_expires_at_idx
  ON auth_tokens (expires_at);

CREATE OR REPLACE FUNCTION set_users_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_updated_at_trigger ON users;
CREATE TRIGGER users_updated_at_trigger
BEFORE UPDATE ON users
FOR EACH ROW
EXECUTE FUNCTION set_users_updated_at();
