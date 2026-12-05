function toggleMenu() {
    const mobileNav = document.getElementById('mobileNav');
    if (mobileNav) mobileNav.classList.toggle('active');
}

document.addEventListener('DOMContentLoaded', () => {
    const triggers = document.querySelectorAll('.menu-toggle, .close-menu, #mobileNav a[href^="#"]');
    triggers.forEach((el) => {
        el.addEventListener('click', toggleMenu)
    });

});

// =========================================================
// VISIBILIDADE DA SENHA
// =========================================================
const passwordToggle = document.getElementById('passwordToggle');
const passwordInput = document.getElementById('password');

if (passwordToggle && passwordInput) {
    passwordToggle.addEventListener('click', () => {
        const showPassword = passwordInput.type === 'password';
        passwordInput.type = showPassword ? 'text' : 'password';
        passwordToggle.textContent = showPassword ? 'OCULTAR' : 'MOSTRAR';
        passwordToggle.setAttribute('aria-label', showPassword ? 'Ocultar senha' : 'Mostrar senha');
    });
}

// =========================================================
// PAINEL DO CLIENTE
// =========================================================
const sidebarButtons = document.querySelectorAll('[data-panel]');
const dashboardPanels = document.querySelectorAll('.dashboard-panel');

sidebarButtons.forEach(button => {
    button.addEventListener('click', () => {
        const targetId = button.dataset.panel;

        sidebarButtons.forEach(item => item.classList.remove('active'));
        dashboardPanels.forEach(panel => panel.classList.remove('active'));

        button.classList.add('active');
        const targetPanel = document.getElementById(targetId);
        if (targetPanel) targetPanel.classList.add('active');
    });
});
