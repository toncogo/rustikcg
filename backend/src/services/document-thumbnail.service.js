const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const sharp = require('sharp');
const HttpError = require('../utils/http-error');

const run = promisify(execFile);
const maxSide = 384;
const waiting = [];
let active = 0;

async function renderPdf(content) {
    // Limit the PDF renderer's address space as well as its time and output.
    const process = run('sh', ['-c', 'ulimit -v 524288 && exec pdftoppm "$@"', 'thumbnail',
        '-q', '-f', '1', '-l', '1', '-singlefile', '-scale-to', String(maxSide), '-jpeg', '-'], {
        encoding: 'buffer', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024
    });
    // A renderer that exits early can close its input before all bytes are written.
    process.child.stdin.on('error', () => {});
    process.child.stdin.end(content);
    const { stdout } = await process;
    if (!stdout.length) throw new Error('Empty thumbnail');
    return stdout;
}

async function thumbnail({ mime, content }) {
    if (active < 2) active++;
    else {
        if (waiting.length >= 12) {
            throw new HttpError(503, 'PREVIEW_BUSY', 'Aguarde um instante e tente abrir a prévia novamente.');
        }
        await new Promise(resolve => waiting.push(resolve));
    }
    try {
        if (mime === 'application/pdf') return await renderPdf(content);
        return await sharp(content, { limitInputPixels: 64000000 })
            .rotate()
            .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
            .flatten({ background: '#fff' })
            .jpeg({ quality: 82 })
            .timeout({ seconds: 5 })
            .toBuffer();
    } catch (error) {
        const status = error.code === 127 || error.code === 'ENOENT' ? 503 : 422;
        throw new HttpError(status, 'PREVIEW_UNAVAILABLE', 'Não foi possível gerar a prévia deste documento.');
    } finally {
        if (waiting.length) waiting.shift()();
        else active--;
    }
}

module.exports = thumbnail;
