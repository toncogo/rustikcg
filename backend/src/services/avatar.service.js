const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const sharp = require('sharp');
const env = require('../config/env');
const withTransaction = require('../utils/with-transaction');
const HttpError = require('../utils/http-error');
const account = require('./account.service');

const PREFIX = '/api/users/me/avatar/';
const FILE_NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.webp$/u;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_STORED_BYTES = 200 * 1024;
let processing = 0;
sharp.cache({ memory: 32, files: 0, items: 32 });
sharp.concurrency(2);

function detectFormat(buffer) {
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
    if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
    return null;
}

function isAnimatedPng(buffer) {
    // Some PNG decoders expose only the first APNG frame in metadata.
    let offset = 8;
    while (offset + 12 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const chunk = buffer.toString('ascii', offset + 4, offset + 8);
        if (chunk === 'acTL') return true;
        if (chunk === 'IEND') break;
        offset += 12 + length;
    }
    return false;
}

async function processImage(buffer, contentType) {
    if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_UPLOAD_BYTES) {
        throw new HttpError(400, 'INVALID_AVATAR', 'Envie uma foto de até 5 MB.');
    }
    const format = detectFormat(buffer);
    if (!format || contentType !== 'image/' + format) {
        throw new HttpError(415, 'INVALID_IMAGE_TYPE', 'O conteúdo deve corresponder a uma imagem JPEG, PNG ou WebP.');
    }
    if (processing >= 2) throw new HttpError(503, 'IMAGE_PROCESSING_BUSY', 'Aguarde alguns instantes antes de enviar a foto.');
    processing += 1;
    try {
        const image = sharp(buffer, { failOn: 'warning', limitInputPixels: 16000000 });
        const metadata = await image.metadata();
        if (metadata.format !== format || (metadata.pages || 1) !== 1 || (format === 'png' && isAnimatedPng(buffer)) ||
            !metadata.width || !metadata.height ||
            metadata.width > 8000 || metadata.height > 8000 || metadata.width * metadata.height > 16000000) {
            throw new Error('Unsupported image dimensions or animation');
        }
        const result = await image.rotate()
            .resize({ width: 512, height: 512, fit: 'cover', withoutEnlargement: true })
            .webp({ quality: 80, effort: 4 })
            .timeout({ seconds: 5 })
            .toBuffer();
        if (result.length > MAX_STORED_BYTES) {
            throw new HttpError(422, 'AVATAR_TOO_COMPLEX', 'Escolha uma foto mais simples para respeitar o limite final de 200 KB.');
        }
        return result;
    } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(422, 'INVALID_IMAGE',
            'Não foi possível processar a foto. Use uma imagem estática válida de até 16 megapixels e 8.000 pixels por lado.');
    } finally {
        processing -= 1;
    }
}

async function discard(url) {
    if (!url?.startsWith(PREFIX)) return;
    const fileName = url.slice(PREFIX.length);
    if (!FILE_NAME.test(fileName)) return;
    try {
        await fs.unlink(path.join(env.avatarStoragePath, fileName));
    } catch (error) {
        if (error.code !== 'ENOENT') console.error('Avatar cleanup failed:', error.code || 'STORAGE_ERROR');
    }
}

async function replace(auth, buffer, contentType) {
    const data = await processImage(buffer, contentType);
    const fileName = crypto.randomUUID() + '.webp';
    const url = PREFIX + fileName;
    await fs.mkdir(env.avatarStoragePath, { recursive: true, mode: 0o700 });
    try {
        await fs.writeFile(path.join(env.avatarStoragePath, fileName), data, { flag: 'wx', mode: 0o600 });
        const result = await withTransaction(async (client) => {
            await account.lockAccount(client, auth);
            const previous = await account.getProfile(auth, client);
            await client.query('UPDATE users SET avatar_url = $2 WHERE id = $1', [auth.userId, url]);
            return { previous: previous.avatar_url, user: await account.getProfile(auth, client) };
        });
        await discard(result.previous);
        return result.user;
    } catch (error) {
        await discard(url);
        throw error;
    }
}

async function remove(auth) {
    const result = await withTransaction(async (client) => {
        await account.lockAccount(client, auth);
        const previous = await account.getProfile(auth, client);
        await client.query('UPDATE users SET avatar_url = NULL WHERE id = $1', [auth.userId]);
        return { previous: previous.avatar_url, user: await account.getProfile(auth, client) };
    });
    await discard(result.previous);
    return result.user;
}

async function read(auth, fileName) {
    const user = await account.getProfile(auth);
    if (!FILE_NAME.test(fileName) || user.avatar_url !== PREFIX + fileName) {
        throw new HttpError(404, 'AVATAR_NOT_FOUND', 'Foto não encontrada.');
    }
    try {
        return await fs.readFile(path.join(env.avatarStoragePath, fileName));
    } catch (error) {
        if (error.code === 'ENOENT') throw new HttpError(404, 'AVATAR_NOT_FOUND', 'Foto não encontrada.');
        throw error;
    }
}

module.exports = { replace, remove, read, discard };
