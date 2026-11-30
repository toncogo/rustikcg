const account = require('../services/account.service');
const avatar = require('../services/avatar.service');
const adminUsers = require('../services/admin-users.service');
const { validateProfile, validateAccountAction } = require('../utils/validation');
const { setSessionCookie } = require('./auth.controller');
const HttpError = require('../utils/http-error');

async function getMe(req, res) {
    res.set('Cache-Control', 'no-store').json({ user: await account.getProfile(req.auth) });
}

async function updateMe(req, res) {
    const user = await account.updateProfile(req.auth, validateProfile(req.body));
    res.set('Cache-Control', 'no-store').json({ user, message: 'Perfil atualizado.' });
}

async function changePassword(req, res) {
    const result = await account.changePassword(req.auth, validateAccountAction(req.body, 'password'));
    setSessionCookie(res, result.sessionJwt);
    res.set('Cache-Control', 'no-store').json({
        user: result.user, message: 'Senha alterada. As outras sessões foram encerradas.'
    });
}

async function startEmailChange(req, res) {
    const result = await account.startEmailChange(req.auth, validateAccountAction(req.body, 'email'));
    res.set('Cache-Control', 'no-store').status(202).json(result);
}

async function verifyEmailChange(req, res) {
    await account.verifyEmailChange(req.auth, validateAccountAction(req.body, 'code'));
    res.set('Cache-Control', 'no-store').json({ message: 'Agora confirme o código enviado ao novo e-mail.' });
}

async function finishEmailChange(req, res) {
    const result = await account.finishEmailChange(req.auth, validateAccountAction(req.body, 'code'));
    setSessionCookie(res, result.sessionJwt);
    res.set('Cache-Control', 'no-store').json({
        user: result.user, message: 'E-mail alterado e confirmado. As outras sessões foram encerradas.'
    });
}

async function uploadAvatar(req, res) {
    const contentType = req.get('Content-Type');
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
        throw new HttpError(415, 'INVALID_IMAGE_TYPE', 'Envie uma imagem JPEG, PNG ou WebP.');
    }
    const user = await avatar.replace(req.auth, req.body, contentType);
    res.set('Cache-Control', 'no-store').json({ user, message: 'Foto atualizada.' });
}

async function cancelEmailChange(req, res) {
    await account.cancelEmailChange(req.auth, validateAccountAction(req.body, 'cancel'));
    res.set('Cache-Control', 'no-store').status(204).end();
}

async function removeAvatar(req, res) {
    const user = await avatar.remove(req.auth);
    res.set('Cache-Control', 'no-store').json({ user, message: 'Foto removida.' });
}

async function getAvatar(req, res) {
    const fileName = req.params.fileName;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.webp$/u.test(fileName)) {
        throw new HttpError(404, 'AVATAR_NOT_FOUND', 'Foto não encontrada.');
    }
    const image = await avatar.read(req.auth, fileName);
    res.set({ 'Content-Type': 'image/webp', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
    res.send(image);
}

async function listAdminUsers(req, res) {
    res.set('Cache-Control', 'no-store');
    const { page = '1', q = '' } = req.query;
    if (typeof page !== 'string' || !/^[1-9]\d{0,9}$/u.test(page) || Number(page) > 4294967295) {
        throw new HttpError(400, 'INVALID_PAGE', 'Informe um número de página válido.');
    }
    if (typeof q !== 'string' || q.length > 254 || /\p{C}/u.test(q)) {
        throw new HttpError(400, 'INVALID_SEARCH', 'Informe uma busca válida de até 254 caracteres.');
    }

    const result = await adminUsers.list(req.auth, Number(page), q.normalize('NFC').trim());
    res.json(result);
}

function adminTarget(req, res) {
    res.set('Cache-Control', 'no-store');
    const { userId } = req.params;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(userId)) {
        throw new HttpError(400, 'INVALID_USER_ID', 'Informe um identificador de usuário válido.');
    }
    return userId.toLowerCase();
}

async function getAdminUser(req, res) {
    const user = await adminUsers.get(req.auth, adminTarget(req, res));
    res.json({ user });
}

async function updateAdminProfile(req, res) {
    const userId = adminTarget(req, res);
    const profile = validateProfile(req.body, { administrative: true });
    const user = await adminUsers.updateProfile(req.auth, userId, profile);
    res.json({ user });
}

async function updateAdminAccess(req, res) {
    const userId = adminTarget(req, res);
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Informe um objeto JSON com o papel ou o estado da conta.');
    }

    const keys = Object.keys(body);
    if (!keys.length || keys.some(key => !['role', 'status'].includes(key)) ||
        ('role' in body && !['USER', 'ADMIN'].includes(body.role)) ||
        ('status' in body && !['ACTIVE', 'DISABLED', 'BLOCKED'].includes(body.status))) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Informe um papel ou estado de conta válido.');
    }
    const user = await adminUsers.updateAccess(req.auth, userId, body);
    res.json({ user });
}

async function deleteAdminUser(req, res) {
    await adminUsers.remove(req.auth, adminTarget(req, res));
    res.status(204).end();
}

module.exports = {
    getMe, updateMe, changePassword, startEmailChange, verifyEmailChange, finishEmailChange,
    uploadAvatar, removeAvatar, getAvatar, cancelEmailChange, listAdminUsers,
    getAdminUser, updateAdminProfile, updateAdminAccess, deleteAdminUser
};
