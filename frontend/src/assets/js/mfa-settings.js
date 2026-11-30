(function () {
  const api = window.RustikApi;
  const status = document.getElementById('mfaStatus');
  const methodForm = document.getElementById('mfaMethodForm');
  const confirmForm = document.getElementById('mfaConfirmForm');
  const emailNotice = document.getElementById('mfaEmailNotice');
  const feedback = document.getElementById('mfaFeedback');
  const qr = document.getElementById('mfaQr');
  const key = document.getElementById('mfaManualKey');
  const cancel = document.getElementById('mfaCancel');
  const methodNames = {
    NONE: 'Desativada',
    EMAIL: 'Código por e-mail',
    TOTP: 'Aplicativo autenticador'
  };

  function renderStatus({ method, emailVerified, totpConfigured }) {
    status.textContent = 'Método atual: ' + methodNames[method];
    const select = methodForm.elements.method;
    select.querySelector('[value="NONE"]').disabled = method === 'NONE';
    select.querySelector('[value="EMAIL"]').disabled = !emailVerified;
    select.querySelector('[value="TOTP"]').disabled = totpConfigured;
    select.value = '';
    emailNotice.hidden = emailVerified;
    methodForm.hidden = false;
    window.dispatchEvent(new CustomEvent('rustik:mfa-updated', { detail: { method } }));
  }

  function clearSetup() {
    qr.removeAttribute('src');
    key.value = '';
    confirmForm.reset();
    confirmForm.hidden = true;
    methodForm.hidden = false;
  }

  function handleSubmit(form, submit) {
    const button = form.querySelector('[type="submit"]');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (button.disabled) return;

      button.disabled = true;
      cancel.disabled = true;
      api.clearMessage(feedback);
      try {
        await submit(api.formObject(form));
      } catch (error) {
        api.showError(feedback, error);
      } finally {
        button.disabled = false;
        cancel.disabled = false;
      }
    });
  }

  handleSubmit(methodForm, async ({ method, password }) => {
    methodForm.elements.password.value = '';
    if (method === 'TOTP') {
      const setup = await api.twoFactor.setupTotp(password);
      qr.src = setup.qrCodeDataUrl;
      key.value = setup.manualEntryKey;
      methodForm.hidden = true;
      confirmForm.hidden = false;
      confirmForm.elements.code.focus();
      return;
    }
    renderStatus(await api.twoFactor.changeMethod(method, password));
    api.showMessage(feedback, 'Método de autenticação atualizado.');
  });

  handleSubmit(confirmForm, async ({ code }) => {
    const result = await api.twoFactor.confirmTotp(code);
    clearSetup();
    renderStatus(result);
    api.showMessage(feedback, 'Aplicativo autenticador ativado.');
  });

  cancel.addEventListener('click', () => {
    clearSetup();
    api.clearMessage(feedback);
    methodForm.elements.method.focus();
  });

  document.getElementById('mfaCopy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(key.value);
      api.showMessage(feedback, 'Chave copiada.');
    } catch {
      key.select();
      api.showMessage(feedback, 'Copie a chave selecionada manualmente.');
    }
  });

  window.addEventListener('pagehide', () => {
    if (!confirmForm.hidden) clearSetup();
  });

  window.addEventListener('pageshow', async () => {
    methodForm.hidden = true;
    status.textContent = 'Carregando configuração…';
    try {
      renderStatus(await api.twoFactor.status());
    } catch (error) {
      status.textContent = 'Configuração indisponível.';
      api.showError(feedback, error);
    }
  });
})();
