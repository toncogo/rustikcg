BEGIN;

-- Each ordinal maps to one code from AAA0000 through ZZZ9999.
ALTER TABLE reservations
    ADD COLUMN IF NOT EXISTS code_number INTEGER GENERATED ALWAYS AS IDENTITY (MINVALUE 0 START WITH 0 MAXVALUE 175759999 NO CYCLE);

ALTER TABLE reservations
    ADD COLUMN IF NOT EXISTS code VARCHAR(7) GENERATED ALWAYS AS (
        chr(65 + code_number / 10000 / 26 / 26) ||
        chr(65 + (code_number / 10000 / 26) % 26) ||
        chr(65 + (code_number / 10000) % 26) ||
        lpad((code_number % 10000)::text, 4, '0')
    ) STORED NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS reservations_code_idx ON reservations(code);

COMMIT;
