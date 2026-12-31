// DeryCuts admin dashboard. Everything here runs behind Supabase Auth — the
// RLS policies in 0001_init.sql only grant table access to `authenticated`,
// so an unauthenticated visitor sees nothing but the login form, no matter
// what this script does.

(function () {
  const configured =
    window.DERYCUTS_SUPABASE_URL &&
    !window.DERYCUTS_SUPABASE_URL.startsWith('VUL_HIER') &&
    window.DERYCUTS_SUPABASE_ANON_KEY &&
    !window.DERYCUTS_SUPABASE_ANON_KEY.startsWith('VUL_HIER');

  if (!configured) {
    document.getElementById('notConfiguredBanner').hidden = false;
    document.getElementById('loginBox').hidden = true;
    return;
  }

  const supabase = window.supabase.createClient(
    window.DERYCUTS_SUPABASE_URL,
    window.DERYCUTS_SUPABASE_ANON_KEY
  );

  const euro = (cents) => '€ ' + (cents / 100).toFixed(2).replace('.', ',').replace(/,00$/, '');
  const dayNames = ['zondag', 'maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag'];

  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2500);
  }

  // ---------------- Auth ----------------
  const loginBox = document.getElementById('loginBox');
  const shell = document.getElementById('adminShell');

  async function refreshAuthUI() {
    const { data: { session } } = await supabase.auth.getSession();
    const logoutBtn = document.getElementById('logoutBtn');
    if (session) {
      loginBox.hidden = true;
      shell.classList.add('visible');
      logoutBtn.style.display = '';
      initDashboard();
    } else {
      loginBox.hidden = false;
      shell.classList.remove('visible');
      logoutBtn.style.display = 'none';
    }
  }

  document.getElementById('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const errBox = document.getElementById('loginError');
    errBox.hidden = true;
    const { error } = await supabase.auth.signInWithPassword({
      email: form.email.value,
      password: form.password.value
    });
    if (error) {
      errBox.textContent = 'Inloggen mislukt — controleer e-mail en wachtwoord.';
      errBox.hidden = false;
      return;
    }
    refreshAuthUI();
  });

  document.getElementById('logoutBtn').addEventListener('click', async () => {
    await supabase.auth.signOut();
    refreshAuthUI();
  });

  document.getElementById('passwordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const errBox = document.getElementById('passwordError');
    const okBox = document.getElementById('passwordSuccess');
    errBox.hidden = true;
    okBox.hidden = true;

    if (form.newPassword.value !== form.newPasswordRepeat.value) {
      errBox.textContent = 'De twee wachtwoorden komen niet overeen.';
      errBox.hidden = false;
      return;
    }

    const { error } = await supabase.auth.updateUser({ password: form.newPassword.value });
    if (error) {
      errBox.textContent = 'Wachtwoord wijzigen is niet gelukt: ' + error.message;
      errBox.hidden = false;
      return;
    }
    form.reset();
    okBox.textContent = 'Wachtwoord gewijzigd. Gebruik het nieuwe wachtwoord vanaf nu om in te loggen.';
    okBox.hidden = false;
  });

  // ---------------- Tabs ----------------
  document.querySelectorAll('.admin-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.admin-tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.admin-panel').forEach((p) => p.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById('panel-' + tab.dataset.tab).classList.add('active');
    });
  });

  let dashboardInitialized = false;
  let currentDay = new Date();
  let cachedServices = [];

  async function initDashboard() {
    if (dashboardInitialized) return;
    dashboardInitialized = true;
    await loadServicesForSelect();
    await loadDay();
    await loadOpeningHours();
    await loadServicesPanel();
    await loadBlockedTimes();

    document.getElementById('prevDay').addEventListener('click', () => { currentDay.setDate(currentDay.getDate() - 1); loadDay(); });
    document.getElementById('nextDay').addEventListener('click', () => { currentDay.setDate(currentDay.getDate() + 1); loadDay(); });
    document.getElementById('todayBtn').addEventListener('click', () => { currentDay = new Date(); loadDay(); });

    document.getElementById('manualBookingForm').addEventListener('submit', onManualBooking);
    document.getElementById('blockForm').addEventListener('submit', onAddBlock);
    document.getElementById('hoursForm').addEventListener('submit', onSaveHours);
    document.getElementById('addServiceForm').addEventListener('submit', onAddService);
  }

  // ---------------- Day overview ----------------
  async function loadDay() {
    const iso = currentDay.toISOString().slice(0, 10);
    document.getElementById('currentDayLabel').textContent =
      currentDay.toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' });

    const dayStart = `${iso}T00:00:00`;
    const dayEnd = `${iso}T23:59:59`;

    const { data, error } = await supabase
      .from('bookings')
      .select('id, starts_at, ends_at, status, customer_name, customer_phone, note, services(name)')
      .gte('starts_at', dayStart)
      .lte('starts_at', dayEnd)
      .order('starts_at');

    const tbody = document.getElementById('dayTableBody');
    tbody.innerHTML = '';
    if (error) {
      tbody.innerHTML = `<tr><td colspan="6">Kan afspraken niet laden (${error.message})</td></tr>`;
      return;
    }
    if (!data || data.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="muted">Geen afspraken op deze dag.</td></tr>';
      return;
    }
    data.forEach((b) => {
      const tr = document.createElement('tr');
      const t = new Date(b.starts_at);
      const time = t.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
      tr.innerHTML = `
        <td>${time}</td>
        <td>${b.services ? b.services.name : ''}</td>
        <td>${b.customer_name}<br><span class="muted" style="font-size:.78rem;">${b.note || ''}</span></td>
        <td><a href="tel:${b.customer_phone}">${b.customer_phone}</a>
            <br><a href="https://wa.me/${b.customer_phone.replace(/[^0-9]/g, '')}" target="_blank" rel="noopener" style="font-size:.78rem;">WhatsApp</a></td>
        <td><span class="pill pill-${b.status}">${b.status}</span></td>
        <td class="row-actions"></td>`;
      const actions = tr.querySelector('.row-actions');
      if (b.status === 'confirmed') {
        actions.appendChild(makeBtn('Gekomen', () => setStatus(b.id, 'completed')));
        actions.appendChild(makeBtn('No-show', () => setStatus(b.id, 'no_show')));
        actions.appendChild(makeBtn('Annuleren', () => setStatus(b.id, 'cancelled')));
      } else {
        actions.appendChild(makeBtn('Terugzetten', () => setStatus(b.id, 'confirmed')));
      }
      tbody.appendChild(tr);
    });
  }

  function makeBtn(label, onClick) {
    const b = document.createElement('button');
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  async function setStatus(id, status) {
    const { error } = await supabase.from('bookings').update({ status }).eq('id', id);
    if (error) { toast('Kon status niet aanpassen'); return; }
    toast('Bijgewerkt');
    loadDay();
  }

  // ---------------- Manual booking ----------------
  async function loadServicesForSelect() {
    const { data } = await supabase.from('services').select('id, name, duration_minutes, price_cents, active').order('sort_order');
    cachedServices = data || [];
    const sel = document.getElementById('manualServiceSelect');
    sel.innerHTML = cachedServices.filter(s => s.active).map(s => `<option value="${s.id}" data-duration="${s.duration_minutes}">${s.name}</option>`).join('');
  }

  async function onManualBooking(e) {
    e.preventDefault();
    const form = e.target;
    const serviceId = form.service.value;
    const duration = Number(form.service.selectedOptions[0].dataset.duration);
    const startsAt = new Date(`${form.date.value}T${form.time.value}:00`);
    const endsAt = new Date(startsAt.getTime() + duration * 60000);

    const { error } = await supabase.from('bookings').insert({
      service_id: serviceId,
      customer_name: form.naam.value,
      customer_phone: form.telefoon.value,
      note: form.opmerking.value || null,
      starts_at: startsAt.toISOString(),
      ends_at: endsAt.toISOString()
    });

    const errBox = document.getElementById('manualBookingError');
    if (error) {
      errBox.hidden = false;
      errBox.textContent = error.message.includes('exclu')
        ? 'Dit tijdslot overlapt met een bestaande afspraak.'
        : 'Boeking toevoegen is mislukt: ' + error.message;
      return;
    }
    errBox.hidden = true;
    form.reset();
    toast('Afspraak toegevoegd');
    loadDay();
  }

  // ---------------- Blocked times ----------------
  async function loadBlockedTimes() {
    const { data } = await supabase.from('blocked_times').select('*').gte('ends_at', new Date().toISOString()).order('starts_at');
    const list = document.getElementById('blockedList');
    list.innerHTML = '';
    (data || []).forEach((b) => {
      const div = document.createElement('div');
      div.className = 'block-item';
      const s = new Date(b.starts_at), e = new Date(b.ends_at);
      div.innerHTML = `<span>${s.toLocaleString('nl-NL')} &rarr; ${e.toLocaleString('nl-NL')} ${b.reason ? '(' + b.reason + ')' : ''}</span>`;
      const del = makeBtn('Verwijderen', async () => {
        await supabase.from('blocked_times').delete().eq('id', b.id);
        loadBlockedTimes();
      });
      div.appendChild(del);
      list.appendChild(div);
    });
    if (!data || data.length === 0) list.innerHTML = '<p class="muted">Geen geblokkeerde tijden gepland.</p>';
  }

  async function onAddBlock(e) {
    e.preventDefault();
    const form = e.target;
    const { error } = await supabase.from('blocked_times').insert({
      starts_at: new Date(`${form.startDate.value}T${form.startTime.value}`).toISOString(),
      ends_at: new Date(`${form.endDate.value}T${form.endTime.value}`).toISOString(),
      reason: form.reason.value || null
    });
    if (error) { toast('Blokkeren mislukt'); return; }
    form.reset();
    toast('Tijd geblokkeerd');
    loadBlockedTimes();
  }

  // ---------------- Opening hours ----------------
  async function loadOpeningHours() {
    const { data } = await supabase.from('opening_hours').select('*').order('weekday');
    const container = document.getElementById('hoursFields');
    container.innerHTML = '';
    (data || []).forEach((h) => {
      const row = document.createElement('div');
      row.className = 'hours-row';
      row.dataset.weekday = h.weekday;
      row.innerHTML = `
        <span class="day-name">${dayNames[h.weekday]}</span>
        <label><input type="checkbox" class="closed-toggle" ${h.closed ? '' : 'checked'}> open</label>
        <input type="time" class="opens" value="${h.opens_at || '10:00'}" ${h.closed ? 'disabled' : ''}>
        <span>&ndash;</span>
        <input type="time" class="closes" value="${h.closes_at || '18:00'}" ${h.closed ? 'disabled' : ''}>`;
      row.querySelector('.closed-toggle').addEventListener('change', (e) => {
        row.querySelector('.opens').disabled = !e.target.checked;
        row.querySelector('.closes').disabled = !e.target.checked;
      });
      container.appendChild(row);
    });
  }

  async function onSaveHours(e) {
    e.preventDefault();
    const rows = document.querySelectorAll('#hoursFields .hours-row');
    const updates = Array.from(rows).map((row) => ({
      weekday: Number(row.dataset.weekday),
      closed: !row.querySelector('.closed-toggle').checked,
      opens_at: row.querySelector('.opens').value,
      closes_at: row.querySelector('.closes').value
    }));
    for (const u of updates) {
      await supabase.from('opening_hours').update({
        closed: u.closed,
        opens_at: u.closed ? null : u.opens_at,
        closes_at: u.closed ? null : u.closes_at
      }).eq('weekday', u.weekday);
    }
    toast('Openingstijden opgeslagen');
  }

  // ---------------- Services ----------------
  async function loadServicesPanel() {
    const { data } = await supabase.from('services').select('*').order('sort_order');
    const list = document.getElementById('servicesList');
    list.innerHTML = '';
    (data || []).forEach((s) => {
      const row = document.createElement('div');
      row.className = 'svc-row';
      row.innerHTML = `
        <input name="name" value="${s.name}">
        <input name="duration" type="number" value="${s.duration_minutes}" title="minuten">
        <input name="price" type="number" step="0.01" value="${(s.price_cents / 100).toFixed(2)}" title="euro">
        <label style="font-size:.8rem;"><input type="checkbox" name="from" ${s.price_is_from ? 'checked' : ''}> vanaf</label>
        <label style="font-size:.8rem;"><input type="checkbox" name="active" ${s.active ? 'checked' : ''}> actief</label>
        <button type="button" data-action="save">Opslaan</button>`;
      row.querySelector('[data-action="save"]').addEventListener('click', async () => {
        await supabase.from('services').update({
          name: row.querySelector('[name="name"]').value,
          duration_minutes: Number(row.querySelector('[name="duration"]').value),
          price_cents: Math.round(Number(row.querySelector('[name="price"]').value) * 100),
          price_is_from: row.querySelector('[name="from"]').checked,
          active: row.querySelector('[name="active"]').checked
        }).eq('id', s.id);
        toast('Dienst opgeslagen');
        loadServicesForSelect();
      });
      list.appendChild(row);
    });
  }

  async function onAddService(e) {
    e.preventDefault();
    const form = e.target;
    await supabase.from('services').insert({
      name: form.name.value,
      duration_minutes: Number(form.duration.value),
      price_cents: Math.round(Number(form.price.value) * 100),
      price_is_from: form.from.checked,
      sort_order: 99
    });
    form.reset();
    toast('Dienst toegevoegd');
    loadServicesPanel();
    loadServicesForSelect();
  }

  refreshAuthUI();
})();
