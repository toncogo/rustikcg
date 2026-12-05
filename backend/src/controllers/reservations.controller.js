const HttpError = require('../utils/http-error');
const reservations = require('../services/reservations.service');
const thumbnail = require('../services/document-thumbnail.service');
const validate = require('../utils/reservation-validation');

function profileKey(req) {
    const type = validate.kind(req.params.kind, validate.personalKinds);
    return [type, validate.profileCompany(type, req.query)];
}

function uploaded(req) {
    return validate.file(req.get('Content-Type')?.split(';')[0].trim().toLowerCase(), req.body);
}

async function listProfile(req, res) {
    res.json({ documents: await reservations.listProfile(req.auth) });
}

async function profileThumbnail(req, res) {
    const version = req.params.version;
    if (!/^[0-9a-f]{64}$/u.test(version)) throw new HttpError(400, 'VALIDATION_ERROR', 'Versão do documento inválida.');
    const doc = await reservations.getProfileFile(req.auth, ...profileKey(req), version);
    res.type('image/jpeg').send(await thumbnail(doc));
}

async function putProfile(req, res) {
    await reservations.putProfile(req.auth, ...profileKey(req), uploaded(req));
    res.sendStatus(204);
}

async function removeProfile(req, res) {
    const tag = req.get('If-Match');
    if (tag !== undefined && !/^"[0-9a-f]{64}"$/u.test(tag)) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Versão do documento inválida.');
    }
    await reservations.removeProfile(req.auth, ...profileKey(req), tag?.slice(1, -1));
    res.sendStatus(204);
}

async function availability(req, res) {
    validate.fields(req.query, ['month']);
    const month = req.query.month;
    if (month !== undefined && (typeof month !== 'string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/u.test(month))) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Informe o mês no formato AAAA-MM.');
    }
    res.set('Cache-Control', 'no-store').json(await reservations.availability(month));
}

async function quote(req, res) {
    res.json(await reservations.quote(req.auth, validate.reservation(req.body, true)));
}

async function create(req, res) {
    res.status(201).json(await reservations.create(req.auth, validate.reservation(req.body)));
}

function list(admin) {
    return async (req, res) => res.json(await reservations.list(req.auth, admin, validate.page(req.query)));
}

function get(admin) {
    return async (req, res) => res.json(await reservations.get(req.auth, admin, validate.reservationReference(req.params.id)));
}

function upload(admin) {
    return async (req, res) => {
        const kind = validate.kind(req.params.kind, admin ? validate.extraKinds : validate.personalKinds);
        res.status(201).json(await reservations.upload(req.auth, admin, validate.uuid(req.params.id), kind, uploaded(req)));
    };
}

function download(admin, preview = false) {
    return async (req, res) => {
        const doc = await reservations.download(req.auth, admin, validate.uuid(req.params.id), validate.uuid(req.params.docId));
        if (preview) {
            res.type('image/jpeg').send(await thumbnail(doc));
            return;
        }
        res.attachment(doc.name).type(doc.mime).send(doc.content);
    };
}

function cancel(admin) {
    return async (req, res) => {
        validate.fields(req.body ?? {}, []);
        await reservations.cancel(req.auth, admin, validate.uuid(req.params.id));
        res.sendStatus(204);
    };
}

async function approve(req, res) {
    await reservations.approve(req.auth, validate.uuid(req.params.id), validate.reviewedDocuments(req.body));
    res.sendStatus(204);
}

async function complete(req, res) {
    validate.fields(req.body ?? {}, []);
    await reservations.complete(req.auth, validate.uuid(req.params.id));
    res.sendStatus(204);
}

module.exports = { availability, listProfile, profileThumbnail, putProfile, removeProfile, quote, create, list, get, upload, download,
    cancel, approve, complete };
