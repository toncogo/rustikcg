#!/usr/bin/env bash
set -euo pipefail

PROJECT="rustikcg-wt-reservation"

# 1. Gera o hash Argon2 sem TTY (-T evita \r no final da string)
HASH=$(docker compose -p "$PROJECT" -f docker-compose.yml -f docker-compose.wt.yml \
  exec -T backend node -e "require('argon2').hash('Senha@123').then(console.log)")

# 2. Insere o usuário passando o hash via variável de ambiente e parâmetro do psql
docker compose -p "$PROJECT" -f docker-compose.yml -f docker-compose.wt.yml \
  exec -T -e USER_HASH="$HASH" db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v password_hash="$USER_HASH"' <<'SQL'
INSERT INTO users (
  name,
  email,
  cpf,
  birth_date,
  password_hash,
  phone,
  city,
  state,
  address,
  profession,
  role,
  account_status,
  email_verified,
  two_factor_method
) VALUES (
  'Usuario Dev',
  'dev@teste.local',
  '12345678909',
  '1995-05-15',
  :'password_hash',
  '67999999999',
  'Campo Grande',
  'MS',
  'Rua Exemplo, 123',
  'Desenvolvedor',
  'ADMIN',
  'ACTIVE',
  TRUE,
  'NONE'
);
SQL