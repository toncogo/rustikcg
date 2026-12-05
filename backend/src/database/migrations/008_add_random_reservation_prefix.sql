BEGIN;

-- Preserve the identity counter and the previous references when upgrading from 007.
ALTER TABLE reservations ALTER COLUMN code_number SET MAXVALUE 99999;
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS code_prefix VARCHAR(3) NOT NULL DEFAULT (
        chr(65 + floor(random() * 26)::integer) ||
        chr(65 + floor(random() * 26)::integer) ||
        chr(65 + floor(random() * 26)::integer)
    ) CHECK (code_prefix ~ '^[A-Z]{3}$');
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS public_code VARCHAR(9) GENERATED ALWAYS AS (
        code_prefix || '-' || lpad(code_number::text, 5, '0')
    ) STORED NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS reservations_public_code_idx ON reservations(public_code);

COMMIT;
