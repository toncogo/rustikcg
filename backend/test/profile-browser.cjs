const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const crypto = require('node:crypto');
const express = require('express');
const sharp = require('sharp');
const { createRuntime } = require('./support/runtime.cjs');

async function main() {
    const runtime = await createRuntime();
    const fixture = await runtime.makeUser();
    const artifacts = path.resolve(__dirname, '../node_modules/.cache/account-browser');
    await fs.mkdir(artifacts, { recursive: true });
    const browserProfile = await fs.mkdtemp(path.join(artifacts, 'chrome-'));
    const app = express();
    app.use((_req, res, next) => {
        res.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; object-src 'none'");
        next();
    });
    app.get('/fixture-session', (_req, res) => {
        require('../src/controllers/auth.controller').setSessionCookie(res, fixture.sessionJwt);
        res.redirect('/profile.html');
    });
    app.use(express.static(path.resolve(__dirname, '../../frontend/src')));
    app.use(runtime.app);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    runtime.env.appOrigin = origin;
    let chrome;
    let socket;
    try {
        chrome = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome', [
            '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
            '--disable-background-networking', '--remote-debugging-port=0', '--user-data-dir=' + browserProfile,
            'about:blank'
        ], { stdio: ['ignore', 'ignore', 'pipe'] });
        const debuggingUrl = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Browser startup timed out')), 15000);
            chrome.once('error', reject);
            chrome.stderr.on('data', (data) => {
                const match = String(data).match(/DevTools listening on (ws:\/\/[^\s]+)/u);
                if (match) { clearTimeout(timeout); resolve(match[1]); }
            });
        });
        const debugOrigin = 'http://' + new URL(debuggingUrl).host;
        const target = await (await fetch(debugOrigin + '/json/new?about:blank', { method: 'PUT' })).json();
        socket = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { socket.addEventListener('open', resolve); socket.addEventListener('error', reject); });
        let sequence = 0;
        const pending = new Map();
        const cspErrors = [];
        socket.addEventListener('message', (event) => {
            const message = JSON.parse(event.data);
            if (message.method === 'Log.entryAdded' && /Content Security Policy/u.test(message.params.entry.text)) cspErrors.push(message.params.entry.text);
            if (!message.id) return;
            const callback = pending.get(message.id);
            pending.delete(message.id);
            if (message.error) callback.reject(new Error(message.error.message));
            else callback.resolve(message.result);
        });
        async function send(method, params = {}) {
            const id = ++sequence;
            return new Promise((resolve, reject) => {
                pending.set(id, { resolve, reject });
                socket.send(JSON.stringify({ id, method, params }));
            });
        }
        async function evaluate(fn, arg) {
            const result = await send('Runtime.evaluate', {
                expression: '(' + fn.toString() + ')(' + JSON.stringify(arg) + ')', returnByValue: true, awaitPromise: true
            });
            if (result.exceptionDetails) throw new Error('Browser script failed: ' + result.exceptionDetails.text);
            return result.result.value;
        }
        async function waitFor(fn) {
            for (let i = 0; i < 200; i += 1) {
                if (await evaluate(fn)) return;
                await delay(50);
            }
            throw new Error('Browser condition timed out: ' + fn.toString());
        }
        const click = (selector) => evaluate((value) => document.querySelector(value).click(), selector);
        const fill = (id, value) => evaluate(({ id, value }) => {
            const element = document.getElementById(id);
            element.value = value;
            element.dispatchEvent(new Event('input', { bubbles: true }));
        }, { id, value });
        await send('Log.enable');
        await send('Page.enable');
        await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
        await require('./support/calendar-browser.cjs')({ runtime, origin, send, click, evaluate, waitFor, fill });
        await send('Page.navigate', { url: origin + '/fixture-session' });
        await waitFor(() => !document.getElementById('editProfileButton')?.disabled);
        assert.equal(await evaluate(() => document.getElementById('profileUserName').textContent), fixture.input.name);
        async function assertViewingState() {
            assert.equal(await evaluate(() => {
                const fields = Array.from(document.querySelectorAll('#profileForm input'));
                return fields.every((field) => {
                    field.focus();
                    return field.disabled && document.activeElement !== field;
                }) && document.getElementById('uploadPhotoButton').hidden &&
                    document.getElementById('removePhotoButton').hidden &&
                    document.getElementById('avatarFile').disabled && document.getElementById('changeEmailButton').disabled;
            }), true, 'Viewing mode blocks fields and hides photo actions');
        }
        await assertViewingState();
        await click('#editProfileButton');
        assert.equal(await evaluate(() => document.getElementById('cpf').readOnly && document.getElementById('age').readOnly && !document.getElementById('birthDate').disabled), true);
        assert.equal(await evaluate(() => !document.getElementById('uploadPhotoButton').hidden &&
            !document.getElementById('uploadPhotoButton').disabled && document.getElementById('removePhotoButton').hidden), true);
        await fill('phone', '+55 (67) 99999-8765');
        await fill('birthDate', '2000-01-01');
        assert.equal(await evaluate(() => document.getElementById('age').value), (new Date().getFullYear() - 2000) + ' anos');
        await click('#profileForm [type="submit"]');
        await waitFor(() => document.getElementById('profileFeedback').textContent.includes('Perfil atualizado.'));
        await assertViewingState();
        assert.equal((await runtime.account.getProfile(fixture.auth)).phone, '+55 (67) 99999-8765');
        for (const width of [1280, 768, 390]) {
            await send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: width < 500 });
            assert.equal(await evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'No horizontal overflow at ' + width);
            assert.equal(await evaluate(() => {
                const input = document.getElementById('phone');
                const style = getComputedStyle(input);
                const canvas = document.createElement('canvas');
                const context = canvas.getContext('2d');
                context.font = style.font;
                return context.measureText(input.value).width <= input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            }), true, 'Full phone visible at ' + width);
            const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
            await fs.writeFile(path.join(artifacts, 'profile-' + width + '.png'), Buffer.from(shot.data, 'base64'));
        }
        await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
        const photoPath = path.join(artifacts, 'upload.png');
        await sharp({ create: { width: 900, height: 600, channels: 3, background: '#886633' } }).png().toFile(photoPath);
        const { root } = await send('DOM.getDocument');
        const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#avatarFile' });
        await send('DOM.setFileInputFiles', { nodeId, files: [photoPath] });
        assert.equal((await runtime.account.getProfile(fixture.auth)).avatar_url, null, 'Upload cannot start outside editing');
        await click('#editProfileButton');
        await fill('profession', 'Profissão em edição');
        await send('DOM.setFileInputFiles', { nodeId, files: [photoPath] });
        await waitFor(() => document.getElementById('avatarFeedback').textContent.includes('Foto atualizada.'));
        await waitFor(() => document.getElementById('profilePhoto').complete && document.getElementById('profilePhoto').naturalWidth > 0);
        assert.equal(await evaluate(() => document.getElementById('profession').value), 'Profissão em edição');
        assert.equal(await evaluate(() => !document.getElementById('removePhotoButton').hidden &&
            document.getElementById('profileForm').classList.contains('editing')), true);
        await click('#removePhotoButton');
        await waitFor(() => document.getElementById('avatarFeedback').textContent.includes('Foto removida.'));
        assert.equal(await evaluate(() => document.getElementById('profession').value), 'Profissão em edição');
        assert.equal((await runtime.account.getProfile(fixture.auth)).avatar_url, null);
        await send('DOM.setFileInputFiles', { nodeId, files: [photoPath] });
        await waitFor(() => document.getElementById('avatarFeedback').textContent.includes('Foto atualizada.'));
        await click('#cancelEditButton');
        await waitFor(() => !document.getElementById('editProfileButton').disabled && !document.getElementById('editProfileButton').hidden);
        await assertViewingState();
        assert.equal(await evaluate(() => document.getElementById('profession').value), fixture.input.profession);
        await click('[data-panel="settingsPanel"]');
        await waitFor(() => !document.getElementById('mfaMethodForm').hidden);
        assert.equal(await evaluate(() => document.querySelector('#mfaMethod option[value="NONE"]').disabled), true);
        await fill('mfaMethod', 'EMAIL');
        await fill('mfaPassword', fixture.input.password);
        await click('#mfaMethodForm [type="submit"]');
        await waitFor(() => document.getElementById('mfaStatus').textContent.includes('Código por e-mail'));
        assert.equal(await evaluate(() => document.querySelector('#mfaMethod option[value="NONE"]').disabled), false);
        await fill('mfaMethod', 'NONE');
        await fill('mfaPassword', fixture.input.password);
        await click('#mfaMethodForm [type="submit"]');
        await waitFor(() => document.getElementById('mfaStatus').textContent.includes('Desativada'));
        assert.equal(await evaluate(() => document.querySelector('#mfaMethod option[value="NONE"]').disabled), true);
        await click('#changePasswordButton');
        const nextPassword = 'Cc!' + crypto.randomBytes(20).toString('hex');
        await fill('currentPassword', fixture.input.password);
        await fill('newPassword', nextPassword);
        await fill('confirmPassword', nextPassword);
        await click('#passwordChangeForm [type="submit"]');
        await waitFor(() => document.getElementById('passwordFeedback').textContent.includes('Senha alterada.'));
        assert.equal(await evaluate(() => document.getElementById('passwordChangedAt').textContent.includes('Sem registro')), false);
        await click('[data-panel="profilePanel"]');
        await click('#editProfileButton');
        await click('#changeEmailButton');
        const nextEmail = crypto.randomUUID() + '@example.test';
        await fill('newEmail', nextEmail);
        await fill('emailChangePassword', nextPassword);
        await click('#emailChangeForm [type="submit"]');
        await waitFor(() => !document.getElementById('emailChangeCodeForm').hidden);
        await fill('emailChangeCode', runtime.deliveries.at(-1).token);
        await click('#emailChangeCodeForm [type="submit"]');
        await waitFor(() => document.getElementById('emailChangeCodeLabel').textContent.includes('NOVO E-MAIL'));
        await fill('emailChangeCode', runtime.deliveries.at(-1).token);
        await click('#emailChangeCodeForm [type="submit"]');
        await waitFor(() => document.getElementById('profileFeedback').textContent.includes('E-mail alterado e confirmado.'));
        assert.equal(await evaluate(() => document.getElementById('profileEmail').value), nextEmail);
        await click('#cancelEditButton');
        await waitFor(() => !document.getElementById('editProfileButton').hidden && !document.getElementById('editProfileButton').disabled);
        await assertViewingState();
        assert.equal(cspErrors.length, 0, 'No CSP violations');
        process.stdout.write('Browser checks passed: synchronized calendars, multi-date login with 2FA, real booking, conflict recovery, edit-only controls, avatar changes preserve drafts, 2FA options, profile, age, CPF, phone at 1280/768/390px, password, email, CSP.\n');
    } finally {
        if (socket) socket.close();
        if (chrome) { chrome.kill(); await once(chrome, 'exit'); }
        server.close();
        await once(server, 'close');
        await runtime.close();
        // The browser profile was generated solely for disposable test accounts.
        await fs.rm(browserProfile, { recursive: true, force: true });
    }
}

main().catch((error) => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
