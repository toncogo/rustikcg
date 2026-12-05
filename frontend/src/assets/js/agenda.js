(function () {
  const calendar = window.RustikCalendar;
  const api = window.RustikApi;
  const byId = id => document.getElementById(id);
  const selected = new Set();
  const multiple = byId('multipleDates');
  const proceed = byId('continueBooking');
  const feedback = byId('agendaFeedback');
  let navigating = false;

  function render() {
    proceed.hidden = !multiple.checked;
    proceed.disabled = navigating || !selected.size;
    calendar.chips(byId('homeSelection'), selected, toggle);
    agenda.render();
  }

  function toggle(day) {
    if (navigating) return;
    if (!selected.delete(day)) selected.add(day);
    api.clearMessage(feedback);
    render();
  }

  function changed(dates) {
    for (const day of dates) selected.delete(day);
    render();
    api.showMessage(feedback, 'Datas que ficaram indisponíveis: ' + dates.map(calendar.displayDate).join(', '), 'error');
  }

  async function openForm(days) {
    if (navigating || !days.length) return;
    navigating = true;
    render();
    try {
      const blocked = await calendar.unavailable(days);
      if (blocked.length) {
        changed(blocked);
        await agenda.refresh();
        return;
      }
      let destination = 'profile.html';
      try {
        await api.request('/api/users/me');
      } catch (error) {
        if (error.status !== 401) throw error;
        destination = 'login.html';
      }
      calendar.saveDates(days);
      window.location.assign(destination);
    } catch (error) {
      api.showError(feedback, error);
    } finally {
      navigating = false;
      render();
    }
  }

  const agenda = calendar.mount(byId('homeCalendar'), selected,
    day => multiple.checked ? toggle(day) : openForm([day]), changed);
  multiple.addEventListener('change', () => {
    selected.clear();
    api.clearMessage(feedback);
    render();
  });
  proceed.addEventListener('click', () => openForm([...selected]));
  render();
  void agenda.refresh('');
})();
