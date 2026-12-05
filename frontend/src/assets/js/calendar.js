(function () {
  const api = window.RustikApi;
  const handoffKey = 'rustik.reservationDates';
  const labels = { DISPONIVEL: 'Disponível', PENDENTE: 'Pendente', RESERVADO: 'Reservado', INDISPONIVEL: 'Indisponível', SEM_CONSULTA: 'Disponibilidade em consulta' };
  const monthFormat = new Intl.DateTimeFormat('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' });

  function displayDate(date) {
    return date.split('-').reverse().join('/');
  }

  function button(text, label) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = text;
    if (label) element.setAttribute('aria-label', label);
    return element;
  }

  function loadMonth(month) {
    return api.request('/api/reservations/availability' + (month ? '?month=' + encodeURIComponent(month) : ''));
  }

  async function unavailable(dates) {
    const months = [...new Set(dates.map(date => date.slice(0, 7)))];
    const calendars = await Promise.all(months.map(loadMonth));
    const available = new Set(calendars.flatMap(calendar =>
      calendar.days.filter(d => d.status === 'DISPONIVEL').map(d => d.date)));
    return dates.filter(date => !available.has(date));
  }

  function saveDates(dates) {
    window.sessionStorage.setItem(handoffKey, JSON.stringify([...dates].sort()));
  }

  function takeDates() {
    const raw = window.sessionStorage.getItem(handoffKey);
    if (!raw) return [];
    window.sessionStorage.removeItem(handoffKey);
    try {
      const dates = JSON.parse(raw);
      return Array.isArray(dates) ? [...new Set(dates.filter(d => typeof d === 'string' && /^[1-9]\d{3}-(0[1-9]|1[0-2])-([012]\d|3[01])$/u.test(d)))].sort() : [];
    } catch { return []; }
  }

  function chips(container, selected, remove) {
    container.replaceChildren();
    for (const day of [...selected].sort()) {
      const chip = button(displayDate(day) + ' ×', 'Remover ' + displayDate(day));
      chip.addEventListener('click', () => remove(day));
      container.append(chip);
    }
  }

  function unverifiedMonth(month) {
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Campo_Grande' }).format(new Date());
    const visibleMonth = month || today.slice(0, 7);
    const lastDay = new Date(visibleMonth + '-01T00:00:00Z');
    lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
    const days = Array.from({ length: lastDay.getUTCDate() }, (_, i) => ({
      date: visibleMonth + '-' + String(i + 1).padStart(2, '0'), status: 'SEM_CONSULTA'
    }));
    return { month: visibleMonth, today, days };
  }

  function mount(root, selected, onPick, onBlocked) {
    const header = document.createElement('div');
    header.className = 'cal-header';
    const previous = button('‹', 'Mês anterior');
    const next = button('›', 'Próximo mês');
    previous.className = next.className = 'btn-cal';
    const title = document.createElement('strong');
    title.className = 'cal-month';
    header.append(previous, title, next);
    const grid = document.createElement('div');
    grid.className = 'cal-grid';
    const message = document.createElement('p');
    message.className = 'cal-message';
    message.setAttribute('role', 'status');
    const retry = button('Tentar novamente');
    retry.className = 'btn-outline-rustik';
    retry.hidden = true;
    const legend = document.createElement('div');
    legend.className = 'cal-legend';
    for (const status of ['DISPONIVEL', 'INDISPONIVEL']) {
      const key = document.createElement('span');
      key.dataset.status = status;
      key.textContent = labels[status];
      legend.append(key);
    }
    root.append(header, grid, legend, message, retry);

    let data = unverifiedMonth();
    let month = data.month;
    let requestId = 0;
    let lastView;
    function render() {
      const view = JSON.stringify([data, [...selected]]);
      if (view === lastView) return;
      lastView = view;
      const focused = grid.contains(document.activeElement) && document.activeElement.dataset.date;
      const first = new Date(data.month + '-01T00:00:00Z');
      title.textContent = monthFormat.format(first);
      previous.disabled = data.month <= data.today.slice(0, 7);
      next.disabled = data.month === '9999-12';
      const cells = [];
      for (const label of ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb']) {
        const day = document.createElement('span');
        day.className = 'day-label';
        day.textContent = label;
        cells.push(day);
      }
      for (let i = 0; i < first.getUTCDay(); i++) cells.push(document.createElement('span'));
      for (const day of data.days) {
        const cell = button(String(Number(day.date.slice(-2))), displayDate(day.date) + ', ' + labels[day.status]);
        cell.dataset.date = day.date;
        cell.dataset.status = day.status;
        cell.className = 'day-cell';
        cell.disabled = day.status !== 'DISPONIVEL';
        if (!cell.disabled) {
          cell.setAttribute('aria-pressed', String(selected.has(day.date)));
          cell.addEventListener('click', () => onPick(day.date));
        }
        if (day.status === 'RESERVADO' || day.status === 'PENDENTE') {
          const stamp = document.createElement('span');
          stamp.className = 'day-stamp';
          stamp.textContent = labels[day.status];
          cell.append(stamp);
        }
        cells.push(cell);
      }
      grid.replaceChildren(...cells);
      if (focused) grid.querySelector('[data-date="' + focused + '"]')?.focus();
    }

    async function refresh(target = month) {
      const id = ++requestId;
      if (target !== month) {
        data = unverifiedMonth(target);
        month = data.month;
        render();
      }
      if (data.days[0].status === 'SEM_CONSULTA') message.textContent = 'Consultando disponibilidade…';
      retry.hidden = true;
      try {
        const result = await loadMonth(target);
        if (id !== requestId) return;
        if (!Array.isArray(result.days) || !result.days.length || !result.today || !result.month) {
          throw new Error('Calendário indisponível.');
        }
        month = result.month;
        data = result;
        message.textContent = '';
        const blocked = result.days.filter(d => selected.has(d.date) && d.status !== 'DISPONIVEL').map(d => d.date);
        if (blocked.length) onBlocked(blocked);
        render();
      } catch (error) {
        if (id !== requestId) return;
        data = unverifiedMonth(month);
        render();
        message.textContent = 'Não foi possível consultar a disponibilidade.';
        retry.hidden = false;
      }
    }

    function step(offset) {
      const date = new Date(month + '-01T00:00:00Z');
      date.setUTCMonth(date.getUTCMonth() + offset);
      void refresh(date.toISOString().slice(0, 7));
    }
    previous.addEventListener('click', () => step(-1));
    next.addEventListener('click', () => step(1));
    retry.addEventListener('click', () => refresh());
    function refreshVisible() {
      if (!document.hidden && root.getClientRects().length) void refresh();
    }
    window.addEventListener('pageshow', refreshVisible);
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    window.setInterval(refreshVisible, 20000);
    render();
    return { refresh, render };
  }

  window.RustikCalendar = { displayDate, unavailable, saveDates, takeDates, chips, mount };
})();
