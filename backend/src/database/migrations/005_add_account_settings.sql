BEGIN;

-- Historical password changes cannot be inferred from users.updated_at.
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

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

COMMIT;
