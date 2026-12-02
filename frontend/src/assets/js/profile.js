(function () {
  const api = window.RustikApi;
  const byId = (id) => document.getElementById(id);
  const form = byId('profileForm');
  const profileFields = Array.from(form.querySelectorAll('input'));
  const editable = Array.from(form.querySelectorAll('[data-profile-editable]'));
  const passwordForm = byId('passwordChangeForm');
  const emailForm = byId('emailChangeForm');
  const codeForm = byId('emailChangeCodeForm');
  const controls = Array.from(document.querySelectorAll(
    '#profilePanel button, #passwordChangeForm button, #changePasswordButton'
  ));
  let user = null;
  let editing = false;
  let busy = false;
  let challenge = null;
  let emailStage = 'old';

  function formatDate(value, includeTime) {
    const date = new Date(value);
    if (!value || !Number.isFinite(date.getTime())) return 'Sem registro';
    return new Intl.DateTimeFormat('pt-BR', includeTime
      ? { dateStyle: 'short', timeStyle: 'short' } : { dateStyle: 'long' }).format(date);
  }

  function formatAge(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
      return 'Não informada';
    }
    const [year, month, day] = value.split('-').map(Number);
    const now = new Date();
    let age = now.getFullYear() - year;
    if (now.getMonth() + 1 < month || (now.getMonth() + 1 === month && now.getDate() < day)) age -= 1;
    return age >= 0 ? age + (age === 1 ? ' ano' : ' anos') : 'Data inválida';
  }

  function updateAge() {
    byId('age').value = formatAge(byId('birthDate').value);
  }

  function syncControls() {
    const canEdit = editing && Boolean(user) && !busy;
    const emailChangeOpen = !byId('emailChangeSection').hidden;
    controls.forEach((control) => { control.disabled = busy || !user; });
    for (const id of ['uploadPhotoButton', 'removePhotoButton']) {
      byId(id).disabled = !canEdit || emailChangeOpen;
    }
    byId('uploadPhotoButton').hidden = !editing || !user;
    byId('avatarHelp').hidden = !editing || !user;
    byId('removePhotoButton').hidden = !editing || !hasAvatar();
    byId('avatarFile').disabled = !canEdit || emailChangeOpen;
    byId('changeEmailButton').disabled = !canEdit;
    byId('changePasswordButton').disabled = busy || !user || editing;
    byId('editProfileButton').disabled = busy || !user || !passwordForm.hidden || !byId('emailChangeSection').hidden;
    byId('reloadProfileButton').disabled = busy;
    profileFields.forEach((field) => { field.disabled = !canEdit || emailChangeOpen; });
    byId('emailChangeSection').querySelectorAll('input, select').forEach((field) => {
      field.disabled = !canEdit;
    });
    form.querySelector('[type="submit"]').disabled = !canEdit || emailChangeOpen;
    byId('editProfileButton').hidden = editing;
    form.classList.toggle('editing', editing);
    form.setAttribute('aria-busy', String(busy));
  }

  function hasAvatar() {
    return /^\/api\/users\/me\/avatar\/[0-9a-f-]{36}\.webp$/u.test(user?.avatar_url || '');
  }

  // Example bookings in reverse creation order for the current profile.
  const exampleReservations = [
    { id: 106, days: ['2026-12-12'], guests: 30, attachments: { identity: 'CNH', residence: 'Comprovante de residência' }, awaitingSignature: true, dates: '12/12/2026', paid: 0, status: 'Pendente' },
    { id: 105, dates: '05/12/2026 — 06/12/2026 (2 diárias)', paid: 1200, status: 'Confirmado' },
    { id: 104, dates: '28/11/2026', paid: 600, status: 'Cancelado' },
    { id: 103, dates: '26/10/2026 — 27/10/2026 (2 diárias)', paid: 1200, status: 'Concluído' },
    { id: 102, dates: '03/10/2026 e 10/10/2026 (2 diárias)', paid: 1200, status: 'Concluído' },
    { id: 101, dates: '19/09/2026', paid: 600, status: 'Concluído' }
  ];
  const reservationPageSize = 5;
  let reservationPage = 0;

  function reservationField(label, value) {
    const field = document.createElement('div');
    const heading = document.createElement('small');
    const content = document.createElement('strong');
    heading.textContent = label;
    content.textContent = value;
    field.append(heading, content);
    return field;
  }

  function reservationCard(booking) {
    const card = document.createElement('details');
    card.className = 'reservation-card';
    const summary = document.createElement('summary');
    const title = document.createElement('strong');
    title.textContent = 'Reserva #' + booking.id;
    const status = document.createElement('span');
    status.className = 'reservation-status';
    status.dataset.status = booking.status;
    status.textContent = booking.status;
    const tenant = reservationField('Locatário', user.name);
    tenant.className = 'reservation-tenant';
    const total = booking.paid.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    summary.append(title, status, tenant, reservationField('Data', booking.dates), reservationField('Total pago', total));
    const hint = document.createElement('span');
    hint.className = 'reservation-hint';
    const updateHint = () => {
      hint.textContent = card.open ? 'Recolher detalhes ▴' : 'Clique para ver mais informações ▾';
    };
    updateHint();
    card.addEventListener('toggle', updateHint);
    summary.append(hint);

    const documents = document.createElement('section');
    documents.className = 'reservation-documents';
    const heading = document.createElement('h3');
    heading.textContent = 'Detalhes da reserva #' + booking.id;
    documents.append(heading);
    const pending = booking.awaitingSignature === true;
    documents.append(
      reservationField('Documentos pessoais', booking.attachments ? Object.values(booking.attachments).join(' · ') : 'CNH · Comprovante de residência'),
      reservationField('Contrato de locação', pending ? 'Aguardando assinatura' : 'Contrato assinado'),
      reservationField('Comprovantes de pagamento', booking.paid === 0 ? 'Nenhum comprovante' : 'Comprovante de transferência'),
      reservationField('Recibos', booking.paid === 0 ? 'Nenhum recibo' : 'Recibo de locação'),
      reservationField('Notas fiscais', 'Nenhuma nota fiscal')
    );
    if (booking.status === 'Cancelado' && !pending) documents.append(reservationField('Distrato', 'Distrato de locação'));
    if (booking.status === 'Pendente') {
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'booking-primary';
      edit.textContent = 'Editar reserva';
      edit.addEventListener('click', () => openReservation(booking));
      documents.append(edit);
    }
    if (['Pendente', 'Confirmado'].includes(booking.status)) {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'reservation-cancel';
      cancel.textContent = 'Cancelar reserva';
      cancel.addEventListener('click', () => {
        booking.status = 'Cancelado';
        const updated = reservationCard(booking);
        updated.open = true;
        card.replaceWith(updated);
        updated.querySelector('summary').focus();
      });
      documents.append(cancel);
    }
    card.append(summary, documents);
    return card;
  }

  function renderReservations() {
    const start = reservationPage * reservationPageSize;
    const pages = Math.ceil(exampleReservations.length / reservationPageSize);
    byId('reservationList').replaceChildren(...exampleReservations.slice(start, start + reservationPageSize).map(reservationCard));
    byId('reservationPage').textContent = 'Página ' + (reservationPage + 1) + ' de ' + pages;
    byId('previousReservations').disabled = reservationPage === 0;
    byId('nextReservations').disabled = reservationPage + 1 >= pages;
  }

  byId('previousReservations').addEventListener('click', () => {
    reservationPage--;
    renderReservations();
  });
  byId('nextReservations').addEventListener('click', () => {
    reservationPage++;
    renderReservations();
  });

  const bookingForm = byId('bookingForm');
  const bookingInputs = bookingForm.elements;

  const dailyRate = 600;
  const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
  let editingBooking = null;
  let selectedDays = new Set();

  function displayDay(day) {
    return day.split('-').reverse().join('/');
  }

  function updateQuote() {
    const subtotal = selectedDays.size * dailyRate;
    const coupon = bookingInputs.coupon.value.trim().toUpperCase();
    const discount = coupon === 'DEMO10' ? subtotal * 0.1 : 0;
    bookingInputs.coupon.setCustomValidity(coupon && coupon !== 'DEMO10' ? 'Cupom não reconhecido.' : '');
    byId('bookingQuote').textContent = selectedDays.size + ' diária(s) × ' + currency.format(dailyRate) +
      ' (demonstrativo) · Desconto: ' + currency.format(discount) + ' · Total: ' + currency.format(subtotal - discount);
  }

  function renderDays() {
    const list = byId('selectedDays');
    list.replaceChildren();
    for (const day of [...selectedDays].sort()) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = displayDay(day) + ' ×';
      remove.setAttribute('aria-label', 'Remover ' + displayDay(day));
      remove.addEventListener('click', () => {
        selectedDays.delete(day);
        renderDays();
        byId('bookingDay').focus();
      });
      list.append(remove);
    }
    updateQuote();
  }

  function openReservation(booking) {
    editingBooking = booking;
    selectedDays = new Set(booking?.days || []);
    for (const key of ['guests', 'cnpj', 'companyType', 'coupon']) bookingInputs[key].value = booking?.[key] || '';
    bookingInputs.company.value = booking?.company || 'no';
    bookingInputs.company.disabled = Boolean(booking);
    bookingInputs.companyType.disabled = Boolean(booking);
    bookingInputs.cnpj.readOnly = Boolean(booking);
    bookingInputs.capacityAcknowledged.checked = Boolean(booking?.capacityAcknowledged);
    byId('bookingDay').value = '';
    for (const field of bookingForm.querySelectorAll('[type="file"]')) field.value = '';
    byId('bookingHeading').textContent = booking ? 'Editar reserva #' + booking.id : 'Nova reserva';
    bookingForm.querySelector('[type="submit"]').textContent = booking ? 'Salvar alterações' : 'Reservar';
    updateBookingRequirements();
    renderDays();
    showBookingForm(true);
  }

  byId('addBookingDay').addEventListener('click', () => {
    const field = byId('bookingDay');
    if (!field.value) {
      field.setCustomValidity('Selecione uma data no calendário.');
      field.reportValidity();
      field.setCustomValidity('');
      return;
    }
    selectedDays.add(field.value);
    field.value = '';
    renderDays();
  });
  bookingInputs.coupon.addEventListener('input', updateQuote);

  function showBookingForm(open) {
    bookingForm.hidden = !open;
    byId('bookingDirectory').hidden = open;
    byId(open ? 'bookingHeading' : 'newReservation').focus();
  }

  const profileDocuments = new Map();

  function setProfileDocument(key, file) {
    if (file) profileDocuments.set(key, file);
    else profileDocuments.delete(key);
    byId('current-' + key).textContent = file ? 'Arquivo atual: ' + file.name : 'Nenhum arquivo anexado.';
    byId('remove-' + key).hidden = !file;
  }

  for (const input of byId('documentsPanel').querySelectorAll('[data-document]')) {
    const key = input.dataset.document;
    byId('remove-' + key).addEventListener('click', () => {
      setProfileDocument(key, null);
      updateBookingRequirements();
      input.focus();
    });
    input.addEventListener('change', () => {
      const file = input.files[0];
      if (!file) return;
      setProfileDocument(key, file);
      input.value = '';
      updateBookingRequirements();
    });
  }

  function updateBookingRequirements() {
    const company = bookingInputs.company.value === 'yes';
    byId('companyFields').hidden = !company;
    byId('companyFields').disabled = !company;
    const needsQsa = bookingInputs.companyType.value === 'other';
    for (const note of bookingForm.querySelectorAll('[data-existing]')) {
      const key = note.dataset.existing;
      const existing = editingBooking?.attachments?.[key] || profileDocuments.get(key)?.name;
      note.textContent = existing ? 'Anexo atual: ' + existing : '';
      bookingInputs[key].required = !existing && (key !== 'qsa' || (company && needsQsa));
    }
    byId('qsaRequirement').textContent = needsQsa ? 'Obrigatório' : 'Obrigatório, exceto para MEI ou empresário individual';
    const exceedsCapacity = bookingInputs.guests.valueAsNumber > 60;
    byId('capacityNotice').hidden = !exceedsCapacity;
    bookingInputs.capacityAcknowledged.required = exceedsCapacity;
    if (!exceedsCapacity) bookingInputs.capacityAcknowledged.checked = false;
    byId('bookingFeedback').textContent = '';
  }

  byId('newReservation').addEventListener('click', () => openReservation(null));
  byId('backToBookings').addEventListener('click', () => showBookingForm(false));
  document.querySelector('[data-panel="reservationsPanel"]').addEventListener('click', () => showBookingForm(false));
  bookingForm.addEventListener('input', updateBookingRequirements);
  bookingForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (byId('bookingDay').value) {
      selectedDays.add(byId('bookingDay').value);
      byId('bookingDay').value = '';
      renderDays();
    }
    if (!selectedDays.size) {
      byId('bookingFeedback').textContent = 'Selecione pelo menos uma data.';
      byId('bookingDay').focus();
      return;
    }
    if (editingBooking && editingBooking.status !== 'Pendente') return;
    const booking = editingBooking || { id: exampleReservations[0].id + 1, status: 'Pendente', paid: 0, awaitingSignature: true };
    booking.days = [...selectedDays].sort();
    booking.dates = booking.days.map(displayDay).join(', ') + (booking.days.length > 1 ? ' (' + booking.days.length + ' diárias)' : '');
    for (const key of ['guests', 'coupon']) booking[key] = bookingInputs[key].value;
    if (!editingBooking) {
      booking.company = bookingInputs.company.value;
      const company = booking.company === 'yes';
      booking.companyType = company ? bookingInputs.companyType.value : '';
      booking.cnpj = company ? bookingInputs.cnpj.value : '';
    }
    booking.capacityAcknowledged = bookingInputs.capacityAcknowledged.checked;
    const attachments = {};
    for (const field of bookingForm.querySelectorAll('[type="file"]:enabled')) {
      const file = field.files[0];
      if (file) setProfileDocument(field.name, file);
      const filename = file?.name || booking.attachments?.[field.name] || profileDocuments.get(field.name)?.name;
      if (filename) attachments[field.name] = filename;
    }
    booking.attachments = attachments;
    if (!editingBooking) {
      exampleReservations.unshift(booking);
      reservationPage = 0;
    }
    renderReservations();
    showBookingForm(false);
  });
  updateBookingRequirements();

  function renderProfile(nextUser, { preserveEdits = false } = {}) {
    user = nextUser;
    renderReservations();
    if (!preserveEdits) editable.forEach((field) => { field.value = user[field.name] || ''; });
    const now = new Date();
    byId('birthDate').max = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') +
      '-' + String(now.getDate()).padStart(2, '0');
    byId('cpf').value = user.cpf ? user.cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/u, '$1.$2.$3-$4') : 'Não informado';
    byId('profileEmail').value = user.email;
    byId('profileUserName').textContent = user.name;
    const parts = user.name.trim().split(/\s+/u);
    byId('sidebarUserName').textContent = parts[0];
    byId('profileInitials').textContent = (parts[0][0] + (parts.length > 1 ? parts.at(-1)[0] : '')).toUpperCase();
    byId('profileJoinedAt').textContent = 'Cadastrado desde ' + formatDate(user.created_at, false);
    byId('profileUpdatedAt').textContent = formatDate(user.updated_at, true);
    byId('profileRole').textContent = user.role === 'ADMIN' ? 'Administrador' : 'Cliente';
    byId('profileVerified').textContent = user.email_verified ? 'Sim' : 'Não';
    byId('profileAccountStatus').textContent = user.account_status === 'ACTIVE' ? '● CADASTRO ATIVO' : 'CADASTRO INDISPONÍVEL';
    byId('passwordChangedAt').textContent = 'Última alteração de senha: ' +
      (user.password_changed_at ? formatDate(user.password_changed_at, true) : 'Sem registro de alterações.');
    const hasPhoto = hasAvatar();
    for (const photo of [byId('profilePhoto'), byId('sidebarAvatar')]) {
      photo.hidden = !hasPhoto;
      if (hasPhoto) photo.src = user.avatar_url;
      else photo.removeAttribute('src');
    }
    byId('profileInitials').hidden = hasPhoto;
    byId('profilePhotoPlaceholder').toggleAttribute('hidden', hasPhoto);
    emailForm.elements.method.querySelector('[value="TOTP"]').disabled = user.two_factor_method !== 'TOTP';
    if (user.two_factor_method !== 'TOTP') emailForm.elements.method.value = 'EMAIL';
    updateAge();
    byId('bookingName').value = user.name;
    byId('bookingCpf').value = byId('cpf').value;
    byId('bookingAge').value = formatAge(String(user.birth_date || '').slice(0, 10));
    byId('bookingProfession').value = user.profession || 'Não informada';
    byId('bookingAddress').value = user.address || 'Não informado';
    byId('bookingNumber').value = 'Não cadastrado separadamente';
    byId('bookingState').value = user.state || 'Não informada';
    byId('bookingCity').value = user.city || 'Não informado';
    byId('newReservation').disabled = false;
    syncControls();
    window.dispatchEvent(new CustomEvent('rustik:profile-updated', { detail: user }));
  }

  async function runAction(feedback, action) {
    if (busy || !user) return;
    busy = true;
    syncControls();
    api.clearMessage(feedback);
    try {
      await action();
    } catch (error) {
      api.showError(feedback, error);
      if (error.status === 401) window.location.replace('login.html');
    } finally {
      busy = false;
      syncControls();
    }
  }

  async function loadProfile() {
    if (busy) return;
    busy = true;
    syncControls();
    byId('reloadProfileButton').hidden = true;
    try {
      const result = await api.request('/api/users/me');
      editing = false;
      renderProfile(result.user);
      api.clearMessage(byId('profileFeedback'));
    } catch (error) {
      user = null;
      api.showError(byId('profileFeedback'), error);
      byId('reloadProfileButton').hidden = false;
      if (error.status === 401) window.location.replace('login.html');
    } finally {
      busy = false;
      syncControls();
    }
  }

  byId('editProfileButton').addEventListener('click', () => {
    editing = true;
    syncControls();
    byId('fullName').focus();
  });
  byId('cancelEditButton').addEventListener('click', async () => {
    await runAction(byId('profileFeedback'), async () => {
      await cancelEmailRequest();
      editing = false;
      renderProfile(user);
    });
    if (!editing) byId('editProfileButton').focus();
  });
  byId('birthDate').addEventListener('input', updateAge);
  byId('reloadProfileButton').addEventListener('click', loadProfile);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!editing || !byId('emailChangeSection').hidden) return;
    const body = api.formObject(form);
    await runAction(byId('profileFeedback'), async () => {
      const result = await api.request('/api/users/me', { method: 'PUT', body });
      editing = false;
      renderProfile(result.user);
      api.showMessage(byId('profileFeedback'), result.message, 'success');
    });
  });

  byId('changePasswordButton').addEventListener('click', () => {
    passwordForm.hidden = false;
    syncControls();
    byId('currentPassword').focus();
  });
  byId('cancelPasswordButton').addEventListener('click', () => {
    passwordForm.reset();
    byId('confirmPassword').setCustomValidity('');
    passwordForm.hidden = true;
    syncControls();
    api.clearMessage(byId('passwordFeedback'));
    byId('changePasswordButton').focus();
  });
  function validatePasswordConfirmation() {
    byId('confirmPassword').setCustomValidity(byId('confirmPassword').value !== byId('newPassword').value
      ? 'A confirmação deve ser igual à nova senha.' : '');
  }
  byId('newPassword').addEventListener('input', validatePasswordConfirmation);
  byId('confirmPassword').addEventListener('input', validatePasswordConfirmation);
  passwordForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    validatePasswordConfirmation();
    if (!passwordForm.reportValidity()) return;
    const body = api.formObject(passwordForm);
    await runAction(byId('passwordFeedback'), async () => {
      const result = await api.request('/api/users/me/password', { method: 'PATCH', body });
      passwordForm.reset();
      passwordForm.hidden = true;
      resetEmailChange();
      editing = false;
      renderProfile(result.user);
      api.showMessage(byId('passwordFeedback'), result.message, 'success');
    });
  });

  function resetEmailChange() {
    challenge = null;
    emailStage = 'old';
    emailForm.reset();
    codeForm.reset();
    emailForm.hidden = false;
    codeForm.hidden = true;
    byId('emailChangeSection').hidden = true;
    api.clearMessage(byId('emailChangeFeedback'));
  }

  async function cancelEmailRequest() {
    if (challenge) await api.request('/api/users/me/email-change', {
      method: 'DELETE', body: { challengeId: challenge.challengeId }
    });
    resetEmailChange();
  }

  byId('changeEmailButton').addEventListener('click', () => {
    if (!editing || busy || !user) return;
    byId('emailChangeSection').hidden = false;
    syncControls();
    byId(challenge ? 'emailChangeCode' : 'newEmail').focus();
  });
  byId('cancelEmailChangeButton').addEventListener('click', async () => {
    await runAction(byId('emailChangeFeedback'), async () => {
      await cancelEmailRequest();
    });
    if (!challenge) byId('changeEmailButton').focus();
  });
  emailForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const body = api.formObject(emailForm);
    await runAction(byId('emailChangeFeedback'), async () => {
      challenge = await api.request('/api/users/me/email-change', { method: 'POST', body });
      emailForm.elements.password.value = '';
      emailStage = 'old';
      emailForm.hidden = true;
      codeForm.hidden = false;
      codeForm.reset();
      byId('emailChangeInstructions').textContent = challenge.method === 'EMAIL'
        ? 'Digite o código enviado ao seu e-mail antigo. Seu endereço será mantido até concluir as duas confirmações.'
        : 'Digite um código novo do aplicativo autenticador. Se acabou de usá-lo no login, aguarde o próximo código.';
      byId('emailChangeCodeLabel').textContent = challenge.method === 'EMAIL' ? 'CÓDIGO DO E-MAIL ANTIGO' : 'CÓDIGO DO APLICATIVO';
      api.showMessage(byId('emailChangeFeedback'), 'Solicitação válida até ' + formatDate(challenge.expiresAt, true) +
        '. Para solicitar outro envio, cancele e reinicie após 60 segundos.');
      byId('emailChangeCode').focus();
    });
  });
  codeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!challenge) return;
    const body = { challengeId: challenge.challengeId, code: codeForm.elements.code.value };
    await runAction(byId('emailChangeFeedback'), async () => {
      const path = emailStage === 'old' ? '/verify' : '/confirm';
      const result = await api.request('/api/users/me/email-change' + path, { method: 'POST', body });
      codeForm.reset();
      if (emailStage === 'old') {
        emailStage = 'new';
        byId('emailChangeInstructions').textContent = 'Confirme agora o código enviado ao novo e-mail: ' + emailForm.elements.email.value;
        byId('emailChangeCodeLabel').textContent = 'CÓDIGO DO NOVO E-MAIL';
        api.showMessage(byId('emailChangeFeedback'), result.message);
        byId('emailChangeCode').focus();
      } else {
        resetEmailChange();
        renderProfile(result.user, { preserveEdits: true });
        api.showMessage(byId('profileFeedback'), result.message, 'success');
        byId('profileEmail').focus();
      }
    });
  });

  byId('uploadPhotoButton').addEventListener('click', () => {
    if (editing && !busy && user) byId('avatarFile').click();
  });
  byId('avatarFile').addEventListener('change', async () => {
    if (!editing || busy || !user || !byId('emailChangeSection').hidden) {
      byId('avatarFile').value = '';
      return;
    }
    const file = byId('avatarFile').files[0];
    if (!file) return;
    await runAction(byId('avatarFeedback'), async () => {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024 || !file.size) {
        throw new Error('Selecione uma imagem JPEG, PNG ou WebP de até 5 MB.');
      }
      const result = await api.request('/api/users/me/avatar', {
        method: 'PUT', headers: { 'Content-Type': file.type }, body: file
      });
      renderProfile(result.user, { preserveEdits: true });
      api.showMessage(byId('avatarFeedback'), result.message, 'success');
    });
    byId('avatarFile').value = '';
  });
  byId('removePhotoButton').addEventListener('click', async () => {
    if (!editing || busy || !user || !byId('emailChangeSection').hidden) return;
    await runAction(byId('avatarFeedback'), async () => {
      const result = await api.request('/api/users/me/avatar', { method: 'DELETE' });
      renderProfile(result.user, { preserveEdits: true });
      api.showMessage(byId('avatarFeedback'), result.message, 'success');
    });
  });
  byId('profilePhoto').addEventListener('error', () => {
    byId('profilePhoto').hidden = true;
    byId('profilePhotoPlaceholder').removeAttribute('hidden');
    api.showMessage(byId('avatarFeedback'), 'Não foi possível carregar a foto. Você pode enviar uma nova imagem.', 'error');
  });
  byId('sidebarAvatar').addEventListener('error', () => {
    byId('sidebarAvatar').hidden = true;
    byId('profileInitials').hidden = false;
  });
  window.addEventListener('rustik:mfa-updated', (event) => {
    if (!user) return;
    user.two_factor_method = event.detail.method;
    emailForm.elements.method.querySelector('[value="TOTP"]').disabled = event.detail.method !== 'TOTP';
    if (event.detail.method !== 'TOTP') emailForm.elements.method.value = 'EMAIL';
  });
  window.addEventListener('pagehide', () => {
    passwordForm.reset();
    byId('confirmPassword').setCustomValidity('');
    resetEmailChange();
  });
  window.addEventListener('pageshow', loadProfile);
})();
