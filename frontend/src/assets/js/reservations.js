(function () {
  const api = window.RustikApi;
  const calendar = window.RustikCalendar;
  const byId = id => document.getElementById(id);
  const base = '/api/reservations';
  const form = byId('bookingForm');
  const fields = form.elements;
  const selected = new Set();
  const directory = byId('bookingDirectory');
  const feedback = byId('bookingFeedback');
  const directoryFeedback = byId('directoryFeedback');
  const companyTypes = { mei: 'MEI', individual: 'EI', other: 'OTHER' };
  const statuses = { PENDENTE: 'Pendente', CONFIRMADO: 'Confirmado', CANCELADO: 'Cancelado', CONCLUIDO: 'Concluído' };
  const kinds = { identity: 'RG ou CNH', residence: 'Comprovante de residência', registration: 'Comprovante de CNPJ',
    qsa: 'QSA', draft: 'Contrato para assinatura', signed: 'Contrato assinado', payment: 'Comprovante Pix',
    receipt: 'Recibo', termination: 'Distrato', amendment: 'Aditivo', refund: 'Comprovante de estorno', other: 'Outro anexo' };
  const accept = 'application/pdf,image/jpeg,image/png';
  const personal = ['identity', 'residence', 'registration', 'qsa'];
  const contracts = ['draft', 'signed', 'termination', 'amendment'];
  const receipts = ['payment', 'receipt', 'refund'];
  const formats = { 'application/pdf': 'PDF', 'image/jpeg': 'JPEG', 'image/png': 'PNG' };
  const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
  const money = cents => currency.format(cents / 100);
  let page = 1;
  let pageRequest = 0;
  let quoteRequest = 0;
  let quoteTimer;
  let submitting = false;
  let openRequest = 0;
  let profileFiles = [];
  let profileRequest = 0;
  let initialized = false;
  let profileLoaded = false;
  let removal = null;
  const profileCards = new Map();
  const busyFiles = new Set();
  const profileCompany = byId('profileDocumentCnpj');
  const removeDialog = byId('removeDocumentDialog');
  const documentRules = {
    identity: 'Documento de identificação com foto.',
    residence: 'Endereço residencial do titular.',
    registration: 'Comprovante de inscrição no CNPJ da empresa.',
    qsa: 'Quadro de sócios e administradores. Dispensado para MEI e empresário individual.'
  };

  function button(text, className) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = className;
    el.textContent = text;
    return el;
  }

  function showError(target, error) {
    if (error.status === 401) {
      if (!form.hidden) calendar.saveDates(selected);
      window.location.replace('login.html');
    } else api.showError(target, error);
  }

  function companyNumber(value) {
    return value.replace(/[./-]/gu, '').trim().toUpperCase();
  }

  function companyKey(kind, value) {
    return ['registration', 'qsa'].includes(kind) ? companyNumber(value) : '';
  }

  function existing(kind, company) {
    return profileFiles.find(doc => doc.kind === kind && doc.cnpj === company);
  }

  function requirements() {
    const company = fields.company.value === 'yes';
    byId('companyFields').hidden = !company;
    byId('companyFields').disabled = !company;
    const needsQsa = company && fields.companyType.value === 'other';
    for (const note of form.querySelectorAll('[data-existing]')) {
      const kind = note.dataset.existing;
      const saved = existing(kind, companyKey(kind, fields.cnpj.value));
      const needed = ['identity', 'residence'].includes(kind) || (kind === 'registration' && company) || (kind === 'qsa' && needsQsa);
      fields[kind].required = needed && !saved;
      fields[kind].disabled = !needed || saved;
      fields[kind].hidden = saved && needed;
      note.textContent = saved && needed ? 'O documento salvo no perfil será anexado automaticamente.' : '';
    }
    byId('qsaRequirement').textContent = needsQsa ? 'Obrigatório' : 'Dispensado para MEI e empresário individual.';
    const exceeds = fields.guests.valueAsNumber > 60;
    byId('capacityNotice').hidden = !exceeds;
    fields.capacityAcknowledged.required = exceeds;
    if (!exceeds) fields.capacityAcknowledged.checked = false;
  }

  function formatCnpj(value) {
    return value.replace(/^([A-Z0-9]{2})([A-Z0-9]{3})([A-Z0-9]{3})([A-Z0-9]{4})(\d{2})$/u, '$1.$2.$3/$4-$5');
  }

  function profilePath(kind, company, suffix = '') {
    return base + '/profile/documents/' + kind + suffix + (company ? '?cnpj=' + encodeURIComponent(company) : '');
  }

  function profilePreview(preview, doc, emptyText) {
    const src = doc && profilePath(doc.kind, doc.cnpj, '/thumbnail/' + doc.version);
    const state = src || emptyText;
    if (preview.dataset.state === state) return;
    preview.dataset.state = state;
    preview.classList.toggle('has-file', !!doc);
    if (!doc) {
      preview.textContent = emptyText;
      return;
    }
    const image = document.createElement('img');
    image.loading = 'lazy';
    image.alt = 'Prévia de ' + kinds[doc.kind];
    image.addEventListener('error', () => { image.replaceWith('Prévia indisponível'); }, { once: true });
    image.src = src;
    const format = document.createElement('span');
    format.className = 'document-format';
    format.textContent = formats[doc.mime];
    preview.replaceChildren(image, format);
  }

  function renderProfileFiles() {
    for (const [kind, card] of profileCards) {
      const company = companyKey(kind, profileCompany.value);
      const companyNeeded = ['registration', 'qsa'].includes(kind) && !/^[A-Z0-9]{12}\d{2}$/u.test(company);
      const doc = existing(kind, company);
      const busy = busyFiles.has(kind);
      const action = doc ? 'Substituir' : 'Anexar';
      card.choose.textContent = action;
      card.choose.setAttribute('aria-label', action + ' ' + kinds[kind]);
      card.choose.disabled = busy || !profileLoaded || companyNeeded;
      card.remove.hidden = !doc;
      card.remove.disabled = busy || !!doc?.in_use;
      card.note.hidden = !doc?.in_use;
      const empty = companyNeeded ? 'Informe o CNPJ da empresa.' : 'Nenhum arquivo anexado';
      profilePreview(card.preview, doc, profileLoaded ? empty : 'Carregando documentos…');
    }
    requirements();
  }

  async function loadFiles() {
    const request = ++profileRequest;
    const result = await api.request(base + '/profile/documents');
    if (request !== profileRequest) return;
    profileFiles = result.documents;
    profileLoaded = true;
    const companies = [...new Set(profileFiles.map(doc => doc.cnpj).filter(Boolean))];
    byId('documentCompanies').replaceChildren(...companies.map(value => new Option(formatCnpj(value))));
    if (!profileCompany.value && companies.length) profileCompany.value = formatCnpj(companies[0]);
    renderProfileFiles();
  }

  function validateFile(file) {
    if (!file || !accept.split(',').includes(file.type) || !file.size || file.size > 5 * 1024 * 1024) {
      throw new Error('Selecione um PDF, JPEG ou PNG de até 5 MB.');
    }
  }

  async function saveProfileFile(kind, company, file, version) {
    const target = byId('profileDocumentFeedback');
    if (busyFiles.has(kind)) return;
    busyFiles.add(kind);
    renderProfileFiles();
    api.clearMessage(target);
    try {
      if (file) validateFile(file);
      const options = file ? { method: 'PUT', body: file } : { method: 'DELETE', headers: { 'If-Match': '"' + version + '"' } };
      await api.request(profilePath(kind, company), options);
      await loadFiles();
      api.showMessage(target, kinds[kind] + (file ? ' salvo no perfil.' : ' removido do perfil.'), 'success');
    } catch (error) {
      if (error.status === 409 || error.status === 412) {
        try { await loadFiles(); } catch (refreshError) { showError(target, refreshError); return; }
      }
      showError(target, error);
    } finally {
      busyFiles.delete(kind);
      renderProfileFiles();
    }
  }

  for (const kind of personal) {
    const element = byId('profileDocumentCard').content.firstElementChild.cloneNode(true);
    const input = element.querySelector('input');
    const choose = element.querySelector('.document-choose');
    const remove = element.querySelector('.document-remove');
    const note = element.querySelector('.document-use');
    element.querySelector('h4').textContent = kinds[kind];
    element.querySelector('.document-rule').textContent = documentRules[kind];
    element.dataset.kind = kind;
    input.id = 'document-' + kind;
    input.accept = fields[kind].accept = accept;
    remove.id = 'remove-' + kind;
    note.id = 'usage-' + kind;
    remove.setAttribute('aria-describedby', note.id);
    remove.setAttribute('aria-label', 'Remover ' + kinds[kind]);
    profileCards.set(kind, { choose, remove, note, preview: element.querySelector('.document-preview') });
    choose.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      const file = input.files[0];
      input.value = '';
      if (file) void saveProfileFile(kind, companyKey(kind, profileCompany.value), file);
    });
    remove.addEventListener('click', () => {
      const doc = existing(kind, companyKey(kind, profileCompany.value));
      if (!doc || doc.in_use) return;
      removal = doc;
      const company = doc.cnpj ? ' da empresa ' + formatCnpj(doc.cnpj) : '';
      byId('removeDocumentPrompt').textContent = 'Deseja remover “' + kinds[kind] + '”' + company + ' do seu perfil?';
      removeDialog.returnValue = '';
      removeDialog.showModal();
    });
    byId(['identity', 'residence'].includes(kind) ? 'holderDocuments' : 'companyDocuments').append(element);
  }
  removeDialog.addEventListener('close', async () => {
    const doc = removal;
    removal = null;
    if (removeDialog.returnValue !== 'remove' || !doc) return;
    await saveProfileFile(doc.kind, doc.cnpj, null, doc.version);
    profileCards.get(doc.kind).choose.focus();
  });
  profileCompany.addEventListener('input', renderProfileFiles);
  renderProfileFiles();

  function queueQuote() {
    clearTimeout(quoteTimer);
    const request = ++quoteRequest;
    const target = byId('bookingQuote');
    target.textContent = selected.size ? 'Consultando valor…' : '';
    if (!selected.size) return;
    const body = { dates: [...selected].sort(), coupon: fields.coupon.value.trim() };
    quoteTimer = setTimeout(async () => {
      try {
        const result = await api.request(base + '/quote', { method: 'POST', body });
        if (request === quoteRequest) {
          target.textContent = 'Diárias: ' + money(result.gross_cents) + ' · Desconto: ' + money(result.discount_cents) +
            ' · Total: ' + money(result.total_cents);
        }
      } catch (error) {
        if (request === quoteRequest) showError(target, error);
      }
    }, 200);
  }

  function renderDays() {
    calendar.chips(byId('selectedDays'), selected, toggleDay);
    picker.render();
    queueQuote();
  }

  function toggleDay(day) {
    if (submitting) return;
    if (!selected.delete(day)) selected.add(day);
    api.clearMessage(byId('dateFeedback'));
    renderDays();
  }

  function removeBlocked(days) {
    for (const day of days) selected.delete(day);
    renderDays();
    api.showMessage(byId('dateFeedback'), 'Datas indisponíveis: ' + days.map(calendar.displayDate).join(', ') +
      '. Confira a seleção antes de reservar.', 'error');
  }

  const picker = calendar.mount(byId('formCalendar'), selected, toggleDay, removeBlocked);
  fields.coupon.addEventListener('input', queueQuote);
  form.addEventListener('input', requirements);

  async function openForm(dates = []) {
    const request = ++openRequest;
    selected.clear();
    for (const day of dates) selected.add(day);
    // Leave the read-only account fields populated by the profile panel.
    for (const key of ['guests', 'cnpj', 'companyType', 'coupon', ...personal]) fields[key].value = '';
    fields.company.value = 'no';
    fields.capacityAcknowledged.checked = false;
    requirements();
    directory.hidden = true;
    form.hidden = false;
    api.clearMessage(feedback);
    api.clearMessage(byId('dateFeedback'));
    byId('bookingHeading').focus();
    renderDays();
    try {
      const results = await Promise.all([calendar.unavailable(dates), loadFiles(), picker.refresh(dates[0]?.slice(0, 7) || '')]);
      if (request === openRequest && results[0].length) removeBlocked(results[0]);
    } catch (error) { if (request === openRequest) showError(feedback, error); }
  }

  function showDirectory() {
    ++openRequest;
    ++quoteRequest;
    clearTimeout(quoteTimer);
    form.hidden = true;
    directory.hidden = false;
    byId('newReservation').focus();
    void loadList();
  }

  async function sendDocument(id, kind, file) {
    validateFile(file);
    await api.request(base + '/' + id + '/documents/' + kind, { method: 'POST', body: file });
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submitting) return;
    const dates = [...selected].sort();
    if (!dates.length) {
      api.showMessage(feedback, 'Selecione pelo menos uma diária.', 'error');
      return;
    }
    submitting = true;
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    form.inert = true;
    api.showMessage(feedback, 'Conferindo as datas…', 'info');
    let created;
    try {
      const files = personal.filter(kind => !fields[kind].disabled && fields[kind].files.length)
        .map(kind => [kind, fields[kind].files[0]]);
      for (const [, file] of files) validateFile(file);
      const blocked = await calendar.unavailable(dates);
      if (blocked.length) {
        removeBlocked(blocked);
        api.clearMessage(feedback);
        await picker.refresh();
        return;
      }
      const company = fields.company.value === 'yes';
      const body = { dates, coupon: fields.coupon.value.trim(), holderType: company ? 'PJ' : 'PF' };
      if (company) Object.assign(body, { cnpj: fields.cnpj.value, companyType: companyTypes[fields.companyType.value] });
      created = await api.request(base, { method: 'POST', body });
      for (const [kind, file] of files) await sendDocument(created.id, kind, file);
      api.showMessage(directoryFeedback, 'Reserva ' + created.code + ' criada. Seu status é Pendente.', 'success');
    } catch (error) {
      if (created) {
        api.showMessage(directoryFeedback, 'Reserva ' + created.code + ' criada. Abra os detalhes para concluir o envio dos documentos. ' +
          error.message, 'error');
      } else {
        showError(feedback, error);
        if (error.status === 409) {
          try {
            const blocked = await calendar.unavailable(dates);
            if (blocked.length) removeBlocked(blocked);
          } catch (reloadError) { showError(feedback, reloadError); }
          await picker.refresh();
        }
      }
    } finally {
      submitting = false;
      submit.disabled = false;
      form.inert = false;
      if (created) {
        page = 1;
        selected.clear();
        showDirectory();
      }
    }
  });

  const detailLabels = { DOCUMENTS: 'Documentação em análise', CONTRACT: 'Preparação do contrato',
    SIGNATURES: 'Aguardando assinaturas', PIX: 'Preparação do Pix', PAYMENT: 'Aguardando pagamento', PAID: 'Pago' };
  function field(name, value) {
    const el = document.createElement('div');
    const label = document.createElement('small');
    label.textContent = name;
    const text = document.createElement('strong');
    text.textContent = value;
    el.append(label, text);
    return el;
  }

  function holderDetails(row) {
    const company = row.holder_type === 'PJ';
    const number = (company ? row.cnpj : row.cpf) || '';
    const formatted = company
      ? formatCnpj(number)
      : number.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/u, '$1.$2.$3-$4');
    const info = document.createElement('div');
    info.className = 'reservation-facts';
    info.append(field(company ? 'CNPJ do Titular' : 'CPF do Titular', formatted || 'Não informado'),
      field('Natureza locatário', company ? 'PJ — Pessoa Jurídica' : 'PF — Pessoa Física'));
    return info;
  }

  function uploadControl(kind, replace, save) {
    const label = document.createElement('label');
    label.className = 'attachment-upload';
    label.textContent = replace ? 'Substituir' : 'Anexar ' + kinds[kind];
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.setAttribute('aria-label', (replace ? 'Substituir ' : 'Anexar ') + kinds[kind]);
    input.addEventListener('change', async () => {
      if (!input.files.length) return;
      input.disabled = true;
      try {
        await save(kind, input.files[0]);
      } catch (error) {
        showError(directoryFeedback, error);
        input.value = '';
        input.disabled = false;
      }
    });
    label.append(input);
    return label;
  }

  function documentTile(id, doc, save, validated) {
    const tile = document.createElement('li');
    const url = base + '/' + id + '/documents/' + doc.id;
    const name = kinds[doc.kind] || kinds.other;
    const preview = document.createElement('div');
    preview.className = 'attachment-preview';
    const image = document.createElement('img');
    image.alt = 'Prévia de ' + name;
    image.loading = 'lazy';
    image.addEventListener('error', () => { image.replaceWith('Prévia indisponível'); }, { once: true });
    image.src = url + '/thumbnail';
    preview.append(image);
    if (validated) {
      tile.className = 'attachment-validated';
      const stamp = document.createElement('span');
      stamp.className = 'validation-stamp';
      stamp.textContent = 'VALIDADO';
      preview.append(stamp);
    }
    const title = document.createElement('strong');
    title.textContent = name;
    const link = document.createElement('a');
    link.href = url;
    link.textContent = 'Baixar ' + (formats[doc.mime] || 'arquivo');
    link.setAttribute('aria-label', link.textContent + ' de ' + name);
    tile.append(preview, title, link);
    if (doc.source === 'PROFILE') {
      const source = document.createElement('small');
      source.textContent = 'Anexado do perfil';
      title.after(source);
    }
    if (!validated && save && personal.includes(doc.kind)) tile.append(uploadControl(doc.kind, true, save));
    return tile;
  }

  function documentGroups(row, save, collapsedGroups) {
    const approved = row.history.some(event => event.action === 'DOCUMENTS_APPROVED');
    const groups = [
      { title: row.holder_type === 'PJ' ? 'Documentos pessoais e da empresa' : 'Documentos pessoais', kinds: personal },
      { title: 'Contratos', kinds: contracts },
      { title: 'Comprovantes', kinds: receipts }
    ];
    const other = { title: 'Outros', documents: [] };
    for (const group of groups) group.documents = [];
    for (const doc of row.documents) {
      const group = groups.find(group => group.kinds.includes(doc.kind)) || other;
      group.documents.push(doc);
    }
    if (other.documents.length) groups.push(other);
    return groups.map(group => {
      const hasDocuments = group.documents.length > 0;
      const section = document.createElement(hasDocuments ? 'details' : 'section');
      section.className = 'attachment-group';
      const heading = document.createElement('h3');
      heading.textContent = group.title + ' ';
      const count = document.createElement('span');
      count.textContent = '(' + group.documents.length + ')';
      heading.append(count);
      if (hasDocuments) {
        section.dataset.group = group.title;
        section.open = !collapsedGroups.includes(group.title);
        const summary = document.createElement('summary');
        summary.append(heading);
        section.append(summary);
        const list = document.createElement('ul');
        list.className = 'attachment-list';
        list.append(...group.documents.map(doc => documentTile(row.id, doc, save, approved && group.kinds === personal)));
        section.append(list);
      } else {
        const empty = document.createElement('p');
        empty.textContent = 'Nenhum documento anexado.';
        section.append(heading, empty);
      }
      if (group.kinds === personal && save && row.missing_documents.length) {
        const uploads = document.createElement('div');
        uploads.className = 'attachment-requests';
        for (const kind of row.missing_documents) uploads.append(uploadControl(kind, false, save));
        section.append(uploads);
      }
      return section;
    });
  }

  async function fillDetails(container, id) {
    try {
      const row = await api.request(base + '/' + id);
      const collapsedGroups = Array.from(container.querySelectorAll('details.attachment-group:not([open])'),
        group => group.dataset.group);
      const info = holderDetails(row);
      container.replaceChildren(info);
      if (row.coupon_used) info.append(field('Cupom', row.coupon_code + ' · Desconto ' + money(row.discount_cents)));
      if (row.status === 'PENDENTE') info.append(field('Etapa', detailLabels[row.stage]));
      if (row.signing_url) {
        const link = document.createElement('a');
        link.href = row.signing_url;
        link.textContent = 'Assinar contrato';
        container.append(link);
      }
      if (row.pix_payload) info.append(field('Pix copia e cola', row.pix_payload));
      const canUpload = row.status === 'PENDENTE' && row.stage === 'DOCUMENTS';
      const save = async (kind, file) => {
        try {
          await sendDocument(id, kind, file);
        } catch (error) {
          if (error.status === 409) await fillDetails(container, id);
          throw error;
        }
        await fillDetails(container, id);
      };
      container.append(...documentGroups(row, canUpload ? save : null, collapsedGroups));
      const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Campo_Grande' }).format(new Date());
      if (['PENDENTE', 'CONFIRMADO'].includes(row.status) && row.dates[0] > today) {
        const cancel = button('Cancelar reserva', 'reservation-cancel');
        cancel.addEventListener('click', async () => {
          if (!window.confirm('Deseja cancelar esta reserva e liberar as datas?')) return;
          cancel.disabled = true;
          try {
            await api.request(base + '/' + id + '/cancel', { method: 'POST' });
            api.showMessage(directoryFeedback, 'Reserva cancelada.', 'success');
            await loadList();
          } catch (error) { showError(directoryFeedback, error); cancel.disabled = false; }
        });
        container.append(cancel);
      }
    } catch (error) { showError(container, error); }
  }

  function card(row) {
    const details = document.createElement('details');
    details.className = 'reservation-card';
    const summary = document.createElement('summary');
    const title = document.createElement('strong');
    title.textContent = 'Reserva ' + '♯' + row.code;
    const status = document.createElement('span');
    status.className = 'reservation-status';
    status.dataset.status = status.textContent = statuses[row.status];
    summary.append(title, status, field('Locatário', row.tenant_name),
      field('Datas', row.dates.map(calendar.displayDate).join(', ')), field('Valor', money(row.total_cents)));
    const body = document.createElement('div');
    body.className = 'reservation-documents';
    details.append(summary, body);
    details.addEventListener('toggle', () => { if (details.open) void fillDetails(body, row.id); });
    return details;
  }

  async function loadList() {
    const request = ++pageRequest;
    const target = byId('reservationList');
    try {
      const result = await api.request(base + '?page=' + page);
      if (request !== pageRequest) return;
      target.replaceChildren(...result.reservations.map(card));
      if (!result.reservations.length) target.textContent = 'Você ainda não tem reservas.';
      byId('reservationPage').textContent = 'Página ' + page;
      byId('previousReservations').disabled = page <= 1;
      byId('nextReservations').disabled = !result.hasNext;
    } catch (error) { if (request === pageRequest) showError(target, error); }
  }

  byId('previousReservations').addEventListener('click', () => { page--; void loadList(); });
  byId('nextReservations').addEventListener('click', () => { page++; void loadList(); });
  byId('newReservation').addEventListener('click', () => openForm());
  byId('backToBookings').addEventListener('click', showDirectory);
  document.querySelector('[data-panel="reservationsPanel"]').addEventListener('click', showDirectory);
  document.querySelector('[data-panel="documentsPanel"]').addEventListener('click', async () => {
    try { await loadFiles(); } catch (error) { showError(byId('profileDocumentFeedback'), error); }
  });
  window.addEventListener('rustik:profile-updated', () => {
    if (initialized) return;
    initialized = true;
    const dates = calendar.takeDates();
    if (dates.length) {
      document.querySelector('[data-panel="reservationsPanel"]').click();
      void openForm(dates);
    }
  });
})();
