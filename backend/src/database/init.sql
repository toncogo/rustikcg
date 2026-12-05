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

BEGIN;

CREATE TABLE IF NOT EXISTS reservation_rates (
    effective_from DATE PRIMARY KEY,
    daily_cents INTEGER NOT NULL CHECK (daily_cents BETWEEN 1 AND 100000000)
);

CREATE TABLE IF NOT EXISTS reservation_coupons (
    code VARCHAR(40) PRIMARY KEY CHECK (code ~ '^[A-Z0-9_-]{1,40}$'),
    percent_off SMALLINT NOT NULL CHECK (percent_off BETWEEN 1 AND 99),
    active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS profile_documents (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('identity', 'residence', 'registration', 'qsa')),
    company TEXT NOT NULL DEFAULT '',
    CHECK ((kind IN ('identity', 'residence') AND company = '') OR
           (kind IN ('registration', 'qsa') AND company ~ '^[A-Z0-9]{12}[0-9]{2}$')),
    mime TEXT NOT NULL,
    content BYTEA NOT NULL,
    PRIMARY KEY (user_id, kind, company)
);

CREATE TABLE IF NOT EXISTS reservations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code_number INTEGER GENERATED ALWAYS AS IDENTITY (MINVALUE 0 START WITH 0 MAXVALUE 99999 NO CYCLE),
    code_prefix VARCHAR(3) NOT NULL DEFAULT (
        chr(65 + floor(random() * 26)::integer) ||
        chr(65 + floor(random() * 26)::integer) ||
        chr(65 + floor(random() * 26)::integer)
    ) CHECK (code_prefix ~ '^[A-Z]{3}$'),
    public_code VARCHAR(9) GENERATED ALWAYS AS (
        code_prefix || '-' || lpad(code_number::text, 5, '0')
    ) STORED NOT NULL,
    code VARCHAR(7) GENERATED ALWAYS AS (
        chr(65 + code_number / 10000 / 26 / 26) ||
        chr(65 + (code_number / 10000 / 26) % 26) ||
        chr(65 + (code_number / 10000) % 26) ||
        lpad((code_number % 10000)::text, 4, '0')
    ) STORED NOT NULL,
    account_id UUID REFERENCES users(id) ON DELETE SET NULL,
    tenant_id UUID NOT NULL,
    tenant_name TEXT NOT NULL,
    cpf VARCHAR(11) NOT NULL,
    holder_type TEXT NOT NULL CHECK (holder_type IN ('PF', 'PJ')),
    cnpj VARCHAR(14),
    company_type TEXT,
    CHECK ((holder_type = 'PF' AND cnpj IS NULL AND company_type IS NULL) OR
           (holder_type = 'PJ' AND cnpj IS NOT NULL AND company_type IS NOT NULL
            AND company_type IN ('MEI', 'EI', 'OTHER'))),
    gross_cents BIGINT NOT NULL CHECK (gross_cents > 0),
    coupon_code TEXT,
    coupon_used BOOLEAN GENERATED ALWAYS AS (coupon_code IS NOT NULL) STORED,
    discount_cents BIGINT NOT NULL CHECK (discount_cents >= 0 AND discount_cents < gross_cents),
    total_cents BIGINT GENERATED ALWAYS AS (gross_cents - discount_cents) STORED,
    status TEXT NOT NULL DEFAULT 'PENDENTE' CHECK (status IN ('PENDENTE','CONFIRMADO','CANCELADO','CONCLUIDO')),
    stage TEXT NOT NULL DEFAULT 'DOCUMENTS' CHECK (stage IN
        ('DOCUMENTS','CONTRACT','SIGNATURES','PIX','PAYMENT','PAID')),
    contract_ref TEXT UNIQUE,
    signing_url TEXT,
    charge_ref TEXT UNIQUE,
    pix_payload TEXT,
    payment_ref TEXT UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS reservations_account_idx ON reservations(account_id, created_at DESC, id);
CREATE UNIQUE INDEX IF NOT EXISTS reservations_code_idx ON reservations(code);
CREATE UNIQUE INDEX IF NOT EXISTS reservations_public_code_idx ON reservations(public_code);

CREATE TABLE IF NOT EXISTS reservation_days (
    reservation_id UUID NOT NULL REFERENCES reservations(id),
    day DATE NOT NULL,
    daily_cents INTEGER NOT NULL CHECK (daily_cents > 0),
    held BOOLEAN NOT NULL DEFAULT TRUE,
    PRIMARY KEY (reservation_id, day)
);
CREATE UNIQUE INDEX IF NOT EXISTS reservation_day_held ON reservation_days(day) WHERE held;

CREATE TABLE IF NOT EXISTS reservation_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reservation_id UUID NOT NULL REFERENCES reservations(id),
    kind TEXT NOT NULL CHECK (kind IN ('identity','residence','registration','qsa','draft','signed',
        'payment','receipt','termination','amendment','refund','other')),
    source TEXT NOT NULL CHECK (source IN ('PROFILE','TENANT','ADMIN','CONTRACT','PIX')),
    actor_id UUID,
    mime TEXT NOT NULL CHECK (mime IN ('application/pdf','image/jpeg','image/png')),
    sha256 CHAR(64) NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    retired_at TIMESTAMPTZ,
    archive_action TEXT CHECK (archive_action IN ('WRITE','REMOVE')),
    pending_content BYTEA,
    CHECK ((archive_action IS NOT DISTINCT FROM 'WRITE') = (pending_content IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS reservation_single_document ON reservation_documents(reservation_id, kind)
    WHERE retired_at IS NULL AND kind IN ('identity','residence','registration','qsa','draft','signed','payment');
CREATE INDEX IF NOT EXISTS reservation_document_list ON reservation_documents(reservation_id, created_at);
CREATE INDEX IF NOT EXISTS reservation_archive_queue ON reservation_documents(reservation_id) WHERE archive_action IS NOT NULL;

CREATE TABLE IF NOT EXISTS reservation_events (
    id BIGSERIAL PRIMARY KEY,
    reservation_id UUID NOT NULL REFERENCES reservations(id),
    action TEXT NOT NULL,
    actor_id UUID,
    document_id UUID REFERENCES reservation_documents(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS reservation_event_list ON reservation_events(reservation_id, id);

COMMIT;
