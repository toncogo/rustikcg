const HttpError = require('./http-error');

const REGISTRATION_FIELDS = new Set([
  'name', 'email', 'password', 'phone', 'city', 'state', 'address', 'profession', 'cpf', 'birth_date'
]);
const PROFILE_FIELDS = new Set([
  'name', 'phone', 'city', 'state', 'address', 'profession', 'birth_date'
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknown(body, allowed) {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Há campos não permitidos na solicitação.');
    }
  }
}

function cleanText(value, field, min, max, errors, pattern) {
  if (typeof value !== 'string') {
    errors[field] = 'Este campo é obrigatório.';
    return '';
  }
  const clean = value.normalize('NFC').trim().replace(/\s+/gu, ' ');
  if (clean.length < min || clean.length > max || /\p{C}/u.test(clean)) {
    errors[field] = 'Informe um valor entre ' + min + ' e ' + max + ' caracteres.';
    return clean;
  }
  if (pattern && !pattern.test(clean)) {
    errors[field] = 'O formato informado não é válido.';
  }
  return clean;
}

function normalizeEmail(value, errors) {
  if (typeof value !== 'string') {
    errors.email = 'Informe um e-mail válido.';
    return '';
  }
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u.test(email)) {
    errors.email = 'Informe um e-mail válido.';
  }
  return email;
}

function normalizeCpf(value, errors) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!/^(?:[0-9]{11}|[0-9]{3}\.[0-9]{3}\.[0-9]{3}-[0-9]{2})$/u.test(input)) {
    errors.cpf = 'Informe um CPF válido com 11 dígitos.';
    return '';
  }

  const cpf = input.replace(/[.-]/gu, '');
  const digits = Array.from(cpf, Number);
  const matchesCheckDigit = (length) => {
    const sum = digits.slice(0, length).reduce(
      (total, digit, index) => total + digit * (length + 1 - index),
      0
    );
    return (sum * 10) % 11 % 10 === digits[length];
  };

  if (/^([0-9])\1{10}$/u.test(cpf) || !matchesCheckDigit(9) || !matchesCheckDigit(10)) {
    errors.cpf = 'Informe um CPF válido.';
  }
  return cpf;
}

function finish(errors, value) {
  if (Object.keys(errors).length) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Revise os campos destacados.', { fields: errors });
  }
  return value;
}

function validateBirthDate(value, errors) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
      value >= '0001-01-01') {
    const date = new Date(value + 'T00:00:00Z');
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value &&
        date <= new Date()) {
      return value;
    }
  }

  errors.birth_date = 'Informe uma data de nascimento válida que não esteja no futuro.';
  return null;
}

function requireBody(body) {
  if (!isRecord(body)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'O corpo da solicitação precisa ser um objeto JSON.');
  }
}

function validateRegistration(body) {
  requireBody(body);
  rejectUnknown(body, REGISTRATION_FIELDS);
  const errors = {};
  const value = {
    name: cleanText(body.name, 'name', 2, 100, errors, /^[\p{L}\p{M}\s.'’-]+$/u),
    email: normalizeEmail(body.email, errors),
    cpf: normalizeCpf(body.cpf, errors),
    birth_date: validateBirthDate(body.birth_date, errors),
    phone: cleanText(body.phone, 'phone', 8, 30, errors, /^\+?[0-9\s().-]+$/u),
    city: cleanText(body.city, 'city', 2, 100, errors),
    state: typeof body.state === 'string' ? body.state.trim().toUpperCase() : '',
    address: cleanText(body.address, 'address', 5, 300, errors),
    profession: cleanText(body.profession, 'profession', 2, 100, errors),
    password: typeof body.password === 'string' ? body.password : ''
  };

  if (!/^[A-Z]{2}$/u.test(value.state)) {
    errors.state = 'Informe a sigla do estado com duas letras.';
  }
  if (typeof body.password !== 'string' || body.password.length < 12 || body.password.length > 128 ||
      !/[a-z]/u.test(body.password) || !/[A-Z]/u.test(body.password) ||
      !/[0-9]/u.test(body.password) || !/[^A-Za-z0-9]/u.test(body.password)) {
    errors.password = 'Use de 12 a 128 caracteres, incluindo maiúscula, minúscula, número e símbolo.';
  }
  return finish(errors, value);
}

function validateLogin(body) {
  requireBody(body);
  rejectUnknown(body, new Set(['email', 'password']));
  const errors = {};
  const value = {
    email: normalizeEmail(body.email, errors),
    password: typeof body.password === 'string' ? body.password : ''
  };
  if (!value.password || value.password.length > 128) {
    errors.password = 'Informe uma senha válida.';
  }
  return finish(errors, value);
}

function validateEmailToken(body) {
  requireBody(body);
  rejectUnknown(body, new Set(['email', 'token']));
  const errors = {};
  const value = {
    email: normalizeEmail(body.email, errors),
    token: typeof body.token === 'string' ? body.token.trim() : ''
  };
  if (!/^[0-9]{6}$/u.test(value.token)) {
    errors.token = 'Informe o código de seis dígitos recebido por e-mail.';
  }
  return finish(errors, value);
}

function validateResend(body) {
  requireBody(body);
  rejectUnknown(body, new Set(['email', 'type']));
  const errors = {};
  const value = {
    email: normalizeEmail(body.email, errors),
    type: typeof body.type === 'string' ? body.type : ''
  };
  if (value.type !== 'EMAIL_VERIFICATION') {
    errors.type = 'Tipo de token inválido.';
  }
  return finish(errors, value);
}

function validateProfile(body, { administrative = false } = {}) {
  requireBody(body);
  rejectUnknown(body, administrative
    ? new Set([...PROFILE_FIELDS, 'email', 'cpf', 'avatar_url'])
    : PROFILE_FIELDS);
  const errors = {};
  const value = {};

  if (Object.keys(body).length === 0) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Informe ao menos um campo para atualizar.');
  }
  if ('email' in body) value.email = normalizeEmail(body.email, errors);
  if ('cpf' in body) value.cpf = normalizeCpf(body.cpf, errors);
  if ('birth_date' in body) value.birth_date = validateBirthDate(body.birth_date, errors);
  if ('name' in body) value.name = cleanText(body.name, 'name', 2, 100, errors, /^[\p{L}\p{M}\s.'’-]+$/u);
  if ('phone' in body) value.phone = cleanText(body.phone, 'phone', 8, 30, errors, /^\+?[0-9\s().-]+$/u);
  if ('city' in body) value.city = cleanText(body.city, 'city', 2, 100, errors);
  if ('state' in body) {
    value.state = typeof body.state === 'string' ? body.state.trim().toUpperCase() : '';
    if (!/^[A-Z]{2}$/u.test(value.state)) errors.state = 'Informe a sigla do estado com duas letras.';
  }
  if ('address' in body) value.address = cleanText(body.address, 'address', 5, 300, errors);
  if ('profession' in body) value.profession = cleanText(body.profession, 'profession', 2, 100, errors);
  if ('avatar_url' in body) {
    const raw = body.avatar_url;
    if (raw === null || raw === '') {
      value.avatar_url = null;
    } else if (typeof raw !== 'string' || raw.length > 2048) {
      errors.avatar_url = 'Informe uma URL de imagem válida.';
    } else {
      try {
        const url = new URL(raw.trim());
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
          throw new Error('URL não permitida.');
        }
        value.avatar_url = url.toString();
      } catch {
        errors.avatar_url = 'Informe uma URL HTTP ou HTTPS válida.';
      }
    }
  }
  return finish(errors, value);
}

function validateMfa(body, action) {
  requireBody(body);
  const allowed = {
    login: ['mfaToken', 'code'],
    method: ['method', 'password'],
    setup: ['password'],
    confirm: ['code']
  }[action];
  rejectUnknown(body, new Set(allowed));
  const errors = {};
  const value = {};
  for (const field of allowed) {
    value[field] = typeof body[field] === 'string' ? body[field] : '';
  }
  if (allowed.includes('code') && !/^[0-9]{6}$/u.test(value.code)) {
    errors.code = 'Informe um código de seis dígitos.';
  }
  if (allowed.includes('password') && (!value.password || value.password.length > 128)) {
    errors.password = 'Informe a senha atual.';
  }
  if (allowed.includes('method') && !['NONE', 'EMAIL'].includes(value.method)) {
    errors.method = 'Selecione um método válido.';
  }
  if (action === 'login' && (!value.mfaToken || value.mfaToken.length > 2048)) {
    errors.mfaToken = 'Volte ao login para iniciar a verificação.';
  }
  return finish(errors, value);
}

function validateAccountAction(body, action) {
    requireBody(body);
    const fields = {
        password: ['currentPassword', 'newPassword', 'confirmPassword'],
        email: ['email', 'method', 'password'],
        code: ['challengeId', 'code'],
        cancel: ['challengeId']
    }[action];
    rejectUnknown(body, new Set(fields));
    const errors = {};
    const value = {};
    for (const field of fields) value[field] = typeof body[field] === 'string' ? body[field] : '';

    if (action === 'password') {
        if (!value.currentPassword || value.currentPassword.length > 128) {
            errors.currentPassword = 'Informe a senha atual.';
        }
        const password = value.newPassword;
        if (password.length < 12 || password.length > 128 || !/[a-z]/u.test(password) ||
            !/[A-Z]/u.test(password) || !/[0-9]/u.test(password) || !/[^A-Za-z0-9]/u.test(password)) {
            errors.newPassword = 'Use de 12 a 128 caracteres, incluindo maiúscula, minúscula, número e símbolo.';
        }
        if (password === value.currentPassword) errors.newPassword = 'Escolha uma senha diferente da atual.';
        if (value.confirmPassword !== password) errors.confirmPassword = 'A confirmação deve ser igual à nova senha.';
    }
    if (action === 'email') {
        value.email = normalizeEmail(body.email, errors);
        if (!['EMAIL', 'TOTP'].includes(value.method)) errors.method = 'Escolha e-mail ou aplicativo autenticador.';
        if (!value.password || value.password.length > 128) errors.password = 'Informe a senha atual.';
    }
    if (action === 'code' || action === 'cancel') {
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value.challengeId)) {
            errors.challengeId = 'Inicie novamente a alteração de e-mail.';
        }
        if (action === 'code' && !/^[0-9]{6}$/u.test(value.code)) errors.code = 'Informe um código de seis dígitos.';
    }
    return finish(errors, value);
}

module.exports = {
  validateAccountAction,
  validateMfa,
  validateRegistration,
  validateLogin,
  validateEmailToken,
  validateResend,
  validateProfile
};
