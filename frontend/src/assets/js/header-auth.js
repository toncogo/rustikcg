(function () {
  const api = window.RustikApi;
  const panelLinks = document.querySelectorAll('[data-panel-link]');
  const sidebarLogout = document.getElementById('logoutButton');
  let signingOut = false;

  async function logout(event) {
    event.preventDefault();
    if (signingOut) return;
    signingOut = true;
    const feedback = event.currentTarget.parentElement.querySelector('.logout-feedback');
    api.clearMessage(feedback);
    try {
      await api.request('/api/auth/logout', { method: 'POST' });
      window.location.replace('login.html');
    } catch (error) {
      api.showError(feedback, error);
    } finally {
      signingOut = false;
    }
  }

  function renderSession(user) {
    const firstName = user ? user.name.trim().split(/\s+/u)[0] : '';
    panelLinks.forEach((link) => {
      link.hidden = false;
      link.textContent = firstName || 'PAINEL';
      link.href = firstName ? 'profile.html' : 'login.html';
      link.classList.toggle('header-user-name', Boolean(firstName));
      if (firstName) link.setAttribute('aria-label', 'Abrir painel de ' + firstName);
      else link.removeAttribute('aria-label');
    });
  }

  async function loadSession() {
    try {
      const result = await api.request('/api/users/me');
      renderSession(result.user);
    } catch (error) {
      if (error.status === 401) {
        renderSession(null);
        if (sidebarLogout) window.location.replace('login.html');
      }
    }
  }

  if (sidebarLogout) sidebarLogout.addEventListener('click', logout);
  window.addEventListener('rustik:profile-updated', (event) => renderSession(event.detail));
  if (!sidebarLogout) window.addEventListener('pageshow', loadSession);
})();
