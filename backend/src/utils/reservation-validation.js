const HttpError = require('./http-error');

const personalKinds = ['identity', 'residence', 'registration', 'qsa'];
const extraKinds = ['receipt', 'termination', 'amendment', 'refund', 'other'];
const extensions = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };

function invalid(message) {
    throw new HttpError(400, 'VALIDATION_ERROR', message);
}

function fields(body, allowed) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.isBuffer(body) ||
        Object.keys(body).some(key => !allowed.includes(key))) {
        invalid('Revise os campos enviados.');
    }
}

function uuid(value) {
    if (typeof value !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value)) {
        invalid('Identificador inválido.');
    }
    return value.toLowerCase();
}

function reservationReference(value) {
    const match = typeof value === 'string' && /^([A-Za-z]{3})-?([0-9]{5})$/u.exec(value);
    if (match) return match[1].toUpperCase() + '-' + match[2];
    if (typeof value === 'string' && /^[A-Za-z]{3}[0-9]{4}$/u.test(value)) return value.toUpperCase();
    return uuid(value);
}

function cnpj(value) {
    const raw = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (!/^(?:[A-Z0-9]{12}\d{2}|[A-Z0-9]{2}\.[A-Z0-9]{3}\.[A-Z0-9]{3}\/[A-Z0-9]{4}-\d{2})$/u.test(raw)) {
        invalid('Informe um CNPJ válido.');
    }
    const clean = raw.replace(/[./-]/gu, '');
    if (/^(.)\1{13}$/u.test(clean)) invalid('Informe um CNPJ válido.');
    for (const length of [12, 13]) {
        let sum = 0;
        for (let i = 0; i < length; i++) {
            sum += (clean.charCodeAt(i) - 48) * (2 + (length - 1 - i) % 8);
        }
        const remainder = sum % 11;
        const digit = remainder < 2 ? 0 : 11 - remainder;
        if (digit !== Number(clean[length])) invalid('Informe um CNPJ válido.');
    }
    return clean;
}

function reservation(body, quoteOnly = false) {
    fields(body, quoteOnly ? ['dates', 'coupon'] : ['dates', 'coupon', 'holderType', 'cnpj', 'companyType']);
    if (!Array.isArray(body.dates) || !body.dates.length || body.dates.some(day => {
        if (typeof day !== 'string' || day < '0001-01-01' || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) return true;
        const date = new Date(day + 'T00:00:00Z');
        return !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day;
    }) || new Set(body.dates).size !== body.dates.length) invalid('Informe datas válidas e sem repetição.');
    let coupon = null;
    if (body.coupon != null && body.coupon !== '') {
        if (typeof body.coupon !== 'string' || !/^[A-Z0-9_-]{1,40}$/iu.test(body.coupon.trim())) {
            invalid('Informe um código de cupom válido.');
        }
        coupon = body.coupon.trim().toUpperCase();
    }
    const result = { dates: [...body.dates].sort(), coupon };
    if (quoteOnly) return result;
    if (body.holderType === 'PF' && body.cnpj == null && body.companyType == null) {
        return { ...result, holderType: 'PF', cnpj: null, companyType: null };
    }
    if (body.holderType === 'PJ' && ['MEI', 'EI', 'OTHER'].includes(body.companyType)) {
        return { ...result, holderType: 'PJ', cnpj: cnpj(body.cnpj), companyType: body.companyType };
    }
    invalid('Revise a titularidade e a natureza jurídica da empresa.');
}

function reviewedDocuments(body) {
    fields(body, ['documentIds']);
    if (!Array.isArray(body.documentIds) || body.documentIds.length < 2 || body.documentIds.length > 4) {
        invalid('Informe os identificadores dos documentos conferidos.');
    }
    return body.documentIds.map(uuid);
}

function requiredKinds(holderType, companyType) {
    if (holderType === 'PF') return ['identity', 'residence'];
    return companyType === 'OTHER' ? personalKinds : ['identity', 'residence', 'registration'];
}

function kind(value, allowed) {
    if (!allowed.includes(value)) invalid('Tipo de documento inválido.');
    return value;
}

function profileCompany(type, query) {
    fields(query, ['cnpj']);
    if (['registration', 'qsa'].includes(type)) return cnpj(query.cnpj);
    if (query.cnpj !== undefined) invalid('Informe CNPJ apenas para documentos da empresa.');
    return '';
}

function file(mime, content) {
    if (!Object.hasOwn(extensions, mime) || !Buffer.isBuffer(content) || !content.length) {
        throw new HttpError(415, 'DOCUMENT_TYPE', 'Envie um documento PDF, JPEG ou PNG.');
    }
    if (content.length > 5 * 1024 * 1024) {
        throw new HttpError(413, 'DOCUMENT_SIZE', 'O documento deve ter até 5 MB.');
    }
    const header = { 'application/pdf': '255044462d', 'image/jpeg': 'ffd8ff', 'image/png': '89504e470d0a1a0a' }[mime];
    if (!content.subarray(0, header.length / 2).equals(Buffer.from(header, 'hex'))) {
        invalid('O conteúdo não corresponde ao formato do documento.');
    }
    return { mime, content };
}

function page(query) {
    fields(query, ['page']);
    const value = query.page ?? '1';
    if (typeof value !== 'string' || !/^[1-9]\d{0,6}$/u.test(value)) invalid('Informe uma página válida.');
    return Number(value);
}

module.exports = { fields, uuid, reservationReference, cnpj, reservation, requiredKinds, kind, profileCompany, file, page,
    extensions, personalKinds, extraKinds, reviewedDocuments };
