(function () {
  const api = window.RustikApi;
  const loginForm = document.getElementById('loginForm');
  const codeForm = document.getElementById('loginCodeForm');
  const feedback = document.getElementById('loginFeedback');
  const instructions = document.getElementById('loginCodeInstructions');
  const backButton = document.getElementById('backToLogin');
  let mfaToken;

  function finishLogin() {
    mfaToken = undefined;
    codeForm.reset();
    window.location.replace('profile.html');
  }

  window.addEventListener('pageshow', async () => {
    try {
      await api.request('/api/users/me');
    } catch {
      return;
    }
    finishLogin();
  });

  function handleSubmit(form, submit) {
    const button = form.querySelector('button[type="submit"]');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (button.disabled) return;

      button.disabled = true;
      backButton.disabled = true;
      api.clearMessage(feedback);
      try {
        await submit(api.formObject(form));
      } catch (error) {
        api.showError(feedback, error);
        if (!codeForm.hidden) {
          codeForm.elements.code.select();
        }
      } finally {
        button.disabled = false;
        backButton.disabled = false;
      }
    });
  }

  backButton.addEventListener('click', () => {
    mfaToken = undefined;
    codeForm.reset();
    codeForm.hidden = true;
    loginForm.hidden = false;
    api.clearMessage(feedback);
    loginForm.elements.email.focus();
  });

  handleSubmit(loginForm, async ({ email, password }) => {
    const response = await api.request('/api/auth/login', {
      method: 'POST',
      body: { email, password }
    });
    loginForm.reset();
    loginForm.elements.email.value = email;
    if (!response.requires2FA) return finishLogin();

    mfaToken = response.mfaToken;
    instructions.textContent = response.method === 'EMAIL'
      ? 'Digite o código de seis dígitos enviado ao seu e-mail.'
      : 'Digite o código de seis dígitos do seu aplicativo autenticador.';
    loginForm.hidden = true;
    codeForm.hidden = false;
    codeForm.elements.code.focus();
  });

  handleSubmit(codeForm, async ({ code }) => {
    await api.twoFactor.verifyLogin(mfaToken, code);
    finishLogin();
  });
})();
