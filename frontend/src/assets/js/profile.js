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

  function updateAge() {
    const value = byId('birthDate').value;
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
      byId('age').value = 'Não informada';
      return;
    }
    const [year, month, day] = value.split('-').map(Number);
    const now = new Date();
    let age = now.getFullYear() - year;
    if (now.getMonth() + 1 < month || (now.getMonth() + 1 === month && now.getDate() < day)) age -= 1;
    byId('age').value = age >= 0 ? age + (age === 1 ? ' ano' : ' anos') : 'Data inválida';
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

  function renderProfile(nextUser, { preserveEdits = false } = {}) {
    user = nextUser;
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
