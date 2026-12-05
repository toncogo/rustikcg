const assert = require('node:assert/strict');
const sharp = require('sharp');
const twoPagePdf = require('./two-page-pdf.cjs');

async function checkCalendars({ runtime, origin, send, click, evaluate, waitFor, fill }) {
    const guest = await runtime.makeUser();
    const service = require('../../src/services/reservations.service');
    const pdf = { mime: 'application/pdf', content: twoPagePdf() };
    await service.putProfile(guest.auth, 'identity', '', pdf);
    const png = await sharp({ create: { width: 90, height: 60, channels: 3, background: '#e0b572' } }).png().toBuffer();
    await runtime.mfa.changeMethod(guest.auth.userId, { method: 'EMAIL', password: guest.input.password });
    await runtime.pool.query('INSERT INTO reservation_rates VALUES ($1,$2)', ['2000-01-01', 22500]);
    const goHome = async () => {
        await send('Page.navigate', { url: origin + '/index.html' });
        await waitFor(() => document.querySelector('#homeCalendar [data-date]'));
    };
    // The next two months have future dates regardless of the day the suite runs.
    async function nextMonth() {
        await click('#homeCalendar [aria-label="Próximo mês"]');
        await waitFor(() => !!document.querySelector('#homeCalendar .day-cell:enabled'));
    }
    async function pickFree() {
        return evaluate(() => {
            const day = document.querySelector('#homeCalendar .day-cell:enabled');
            day.click();
            return day.dataset.date;
        });
    }
    async function fillBooking() {
        await evaluate(bytes => {
            const fields = document.getElementById('bookingForm').elements;
            fields.guests.value = '20';
            const data = new DataTransfer();
            data.items.add(new File([Uint8Array.from(bytes)], 'residence.png', { type: 'image/png' }));
            fields.residence.files = data.files;
            fields.residence.dispatchEvent(new Event('input', { bubbles: true }));
        }, [...png]);
    }
    async function replaceIdentity() {
        await evaluate(bytes => {
            const input = document.querySelector('.attachment-upload input[aria-label="Substituir RG ou CNH"]');
            const data = new DataTransfer();
            data.items.add(new File([Uint8Array.from(bytes)], 'identity.png', { type: 'image/png' }));
            input.files = data.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
        }, [...png]);
    }

    await send('Network.enable');
    await send('Network.setBlockedURLs', { urls: ['*/api/reservations/availability*'] });
    await goHome();
    await waitFor(() => document.querySelector('#homeCalendar .cal-message')?.textContent.includes('Não foi possível'));
    assert.equal(await evaluate(() => document.querySelectorAll('#homeCalendar .day-cell:disabled').length >= 28), true);
    assert.equal(await evaluate(() => !!document.querySelector('#homeCalendar .day-cell:enabled')), false);
    await send('Network.setBlockedURLs', { urls: [] });
    await click('#homeCalendar > button');
    await waitFor(() => !document.querySelector('#homeCalendar [data-status="SEM_CONSULTA"]'));
    await nextMonth();
    await click('#multipleDates');
    const first = await pickFree();
    await nextMonth();
    const second = await pickFree();
    await click('#continueBooking');
    await waitFor(() => !!document.getElementById('loginForm'));
    await fill('email', guest.input.email);
    await fill('password', guest.input.password);
    await click('#loginForm [type="submit"]');
    await waitFor(() => !document.getElementById('loginCodeForm').hidden);
    await fill('loginCode', runtime.deliveries.at(-1).token);
    await click('#loginCodeForm [type="submit"]');
    await waitFor(() => document.querySelectorAll('#selectedDays button').length === 2 &&
        !!document.querySelector('#formCalendar .day-cell[aria-pressed="true"]'));
    assert.equal(await evaluate(() => document.getElementById('bookingForm').hidden), false);
    await waitFor(() => document.getElementById('bookingForm').elements.identity.hidden);
    await fillBooking();
    await click('#bookingForm [type="submit"]');
    await waitFor(() => document.querySelector('.reservation-status')?.textContent === 'Pendente');
    const { rows: [booking] } = await runtime.pool.query('SELECT id,public_code AS code,status FROM reservations WHERE account_id=$1', [guest.auth.userId]);
    assert.equal(booking.status, 'PENDENTE');
    assert.match(booking.code, /^[A-Z]{3}-[0-9]{5}$/u);
    assert.equal(await evaluate(() => document.querySelector('.reservation-card summary strong').textContent), 'Reserva ' + booking.code);
    assert.ok((await evaluate(() => document.getElementById('directoryFeedback').textContent)).includes(booking.code));
    const { rows } = await runtime.pool.query('SELECT day::text FROM reservation_days WHERE reservation_id=$1 ORDER BY day', [booking.id]);
    assert.deepEqual(rows.map(row => row.day), [first, second]);
    assert.equal((await runtime.pool.query('SELECT kind FROM reservation_documents WHERE reservation_id=$1', [booking.id])).rows.length, 2);
    await click('.reservation-card summary');
    await waitFor(() => document.querySelectorAll('.attachment-preview img').length === 2 &&
        Array.from(document.querySelectorAll('.attachment-preview img')).every(image => image.naturalWidth > 0));
    const facts = await evaluate(() => document.querySelector('.reservation-facts').textContent);
    assert.ok(facts.includes('CPF do Titular' + guest.input.cpf.replace(/^(...)(...)(...)(..)$/u, '$1.$2.$3-$4')));
    assert.ok(facts.includes('PF — Pessoa Física'));
    assert.ok(!facts.includes('R$'));
    assert.deepEqual(await evaluate(() => Array.from(document.querySelectorAll('.attachment-group h3'), el => el.textContent)),
        ['Documentos pessoais (2)', 'Contratos (0)', 'Comprovantes (0)']);
    await waitFor(() => !!document.querySelector('.attachment-upload input[aria-label="Substituir RG ou CNH"]'));
    assert.equal(await evaluate(() => document.querySelector('.attachment-list small').textContent), 'Anexado do perfil');
    const initial = await evaluate(() => document.querySelector('.attachment-list a').href);
    await replaceIdentity();
    await waitFor(() => !document.querySelector('.attachment-list small') &&
        document.querySelectorAll('.attachment-preview img').length === 2);
    assert.equal(await evaluate(url => Array.from(document.querySelectorAll('.attachment-list a')).some(a => a.href === url), initial), false);
    const operator = await runtime.makeUser();
    await runtime.pool.query("UPDATE users SET role='ADMIN',two_factor_method='EMAIL' WHERE id=$1", [operator.auth.userId]);
    const admin = { ...operator.auth, role: 'ADMIN', mfaVerified: true };
    const beforeApproval = await service.get(admin, true, booking.id);
    await service.approve(admin, booking.id, beforeApproval.documents.map(doc => doc.id));
    // The panel is still open when the server records approval.
    await replaceIdentity();
    await waitFor(() => document.querySelectorAll('.validation-stamp').length === 2);
    assert.equal(await evaluate(() => document.querySelectorAll('.attachment-upload').length), 0);
    assert.equal(await evaluate(() => document.querySelector('.validation-stamp').textContent), 'VALIDADO');
    assert.equal(await evaluate(() => document.querySelectorAll('.attachment-list a').length), 2);

    await goHome();
    await nextMonth();
    const stamp = day => evaluate(date => document.querySelector('[data-date="' + date + '"] .day-stamp')?.textContent, day);
    assert.equal(await stamp(first), 'Pendente');
    const third = await pickFree();
    await waitFor(() => !!document.querySelector('#formCalendar .day-cell[aria-pressed="true"]'));
    assert.equal(await stamp(first), 'Pendente');
    await click('#formCalendar .day-cell[aria-pressed="false"]');
    const rival = await runtime.makeUser();
    await service.create(rival.auth, { dates: [third], holderType: 'PF', coupon: null, companyType: null, cnpj: null });
    await fillBooking();
    await click('#bookingForm [type="submit"]');
    await waitFor(() => document.querySelectorAll('#selectedDays button').length === 1 &&
        document.getElementById('dateFeedback')?.textContent.includes('indisponíveis'));
    assert.equal((await runtime.pool.query('SELECT id FROM reservations WHERE account_id=$1', [guest.auth.userId])).rows.length, 1);

    await goHome();
    await nextMonth();
    await runtime.pool.query("UPDATE reservations SET status='CONFIRMADO' WHERE id=$1", [booking.id]);
    await evaluate(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => !!document.querySelector('#homeCalendar [data-status="RESERVADO"]:disabled'));
    assert.equal(await stamp(first), 'Reservado');
    await runtime.pool.query("UPDATE reservations SET created_at=NOW()-INTERVAL '90 minutes' WHERE account_id=$1", [rival.auth.userId]);
    const { rows: [account] } = await runtime.pool.query('SELECT session_version FROM users WHERE id=$1', [guest.auth.userId]);
    await service.cancel({ ...guest.auth, sessionVersion: account.session_version }, false, booking.id);
    await evaluate(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => !document.querySelector('#homeCalendar .day-stamp') && !!document.querySelector('#homeCalendar .day-cell:enabled'));
    for (const day of [first, third]) {
        assert.equal(await evaluate(date => document.querySelector('[data-date="' + date + '"]').disabled, day), false);
    }
    const activeGuest = { ...guest.auth, sessionVersion: account.session_version };
    const company = await service.create(activeGuest, {
        dates: [first], holderType: 'PJ', coupon: null, companyType: 'EI', cnpj: '12ABC34501DE35'
    });
    for (const kind of ['amendment', 'refund', 'other']) await service.upload(admin, true, company.id, kind, pdf);
    await send('Page.navigate', { url: origin + '/profile.html' });
    await waitFor(() => !document.getElementById('newReservation')?.disabled && !!document.getElementById('newReservation'));
    await click('[data-panel="reservationsPanel"]');
    await waitFor(() => document.querySelectorAll('.reservation-card').length === 2);
    await click('.reservation-card summary');
    await waitFor(() => document.querySelectorAll('.attachment-group').length === 4);
    assert.deepEqual(await evaluate(() => Array.from(document.querySelectorAll('.attachment-group h3'), el => el.textContent)),
        ['Documentos pessoais e da empresa (1)', 'Contratos (1)', 'Comprovantes (1)', 'Outros (1)']);
    const companyFacts = await evaluate(() => document.querySelector('.reservation-facts').textContent);
    assert.ok(companyFacts.includes('CNPJ do Titular12.ABC.345/01DE-35'));
    assert.ok(companyFacts.includes('PJ — Pessoa Jurídica'));
    assert.equal(await evaluate(() => document.querySelectorAll('.validation-stamp').length), 0);
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    assert.equal(await evaluate(() => Array.from(document.querySelectorAll('.attachment-group')).every(group =>
        group.scrollWidth <= group.clientWidth + 1 && group.getBoundingClientRect().right <= innerWidth)), true);
    await click('[data-panel="documentsPanel"]');
    await waitFor(() => document.querySelector('#holderDocuments img')?.naturalWidth > 0);
    assert.equal(await evaluate(() => document.getElementById('remove-identity').disabled), true);
    assert.equal(await evaluate(() => !document.getElementById('usage-identity').hidden), true);
    assert.equal(await evaluate(() => {
        const cards = Array.from(document.querySelectorAll('#holderDocuments .document-slot'), el => el.getBoundingClientRect());
        return cards[1].top >= cards[0].bottom && cards.every(card => card.left >= 0 && card.right <= innerWidth);
    }), true);
    const identity = '[data-kind="identity"]';
    assert.equal(await evaluate(selector => document.querySelector(selector + ' .document-choose').textContent, identity), 'Substituir');
    await evaluate(bytes => {
        const input = document.getElementById('document-identity');
        const files = new DataTransfer();
        files.items.add(new File([Uint8Array.from(bytes)], 'new-identity.png', { type: 'image/png' }));
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }, [...png]);
    await waitFor(() => document.querySelector('#holderDocuments .document-format')?.textContent === 'PNG' &&
        !document.getElementById('remove-identity').disabled && document.querySelector('#holderDocuments img')?.naturalWidth > 0);
    assert.deepEqual((await service.download(activeGuest, false, company.id, company.documents[0].id)).content, pdf.content);
    await click('#remove-identity');
    await waitFor(() => document.getElementById('removeDocumentDialog').open);
    assert.match(await evaluate(() => document.getElementById('removeDocumentPrompt').textContent), /RG ou CNH/u);
    await click('#removeDocumentDialog [value="cancel"]');
    assert.equal((await service.listProfile(activeGuest)).some(doc => doc.kind === 'identity'), true);
    await click('#remove-identity');
    await click('#removeDocumentDialog [value="remove"]');
    await waitFor(() => document.getElementById('remove-identity').hidden &&
        document.querySelector('#holderDocuments .document-choose').textContent === 'Anexar');
    assert.equal((await service.listProfile(activeGuest)).some(doc => doc.kind === 'identity'), false);
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
    assert.equal(await evaluate(() => {
        const cards = Array.from(document.querySelectorAll('#holderDocuments .document-slot'), el => el.getBoundingClientRect());
        return cards[0].top === cards[1].top && cards[0].right < cards[1].left;
    }), true);
}

module.exports = checkCalendars;
