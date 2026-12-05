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
