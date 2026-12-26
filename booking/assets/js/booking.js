// DeryCuts booking flow — talks directly to Supabase (no custom server needed).
// Security lives in Postgres: RLS policies + the get_available_slots /
// create_booking / cancel_booking functions in supabase/migrations/0001_init.sql.

(function () {
  const configured =
    window.DERYCUTS_SUPABASE_URL &&
    !window.DERYCUTS_SUPABASE_URL.startsWith('VUL_HIER') &&
    window.DERYCUTS_SUPABASE_ANON_KEY &&
    !window.DERYCUTS_SUPABASE_ANON_KEY.startsWith('VUL_HIER');

  const notConfiguredBanner = document.getElementById('notConfiguredBanner');
  if (!configured) {
    if (notConfiguredBanner) notConfiguredBanner.hidden = false;
    return; // don't touch the DOM further until real credentials exist
  }

  const supabase = window.supabase.createClient(
    window.DERYCUTS_SUPABASE_URL,
    window.DERYCUTS_SUPABASE_ANON_KEY
  );

  const euro = (cents) => '€ ' + (cents / 100).toFixed(2).replace('.', ',').replace(/,00$/, '');
  const dayNames = ['zondag', 'maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag'];
  const monthNames = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];

  const state = { service: null, date: null, slot: null };

  const steps = Array.from(document.querySelectorAll('.step'));
  function showStep(n) {
    steps.forEach((el) => (el.hidden = Number(el.dataset.step) !== n));
    document.querySelectorAll('.progress-dot').forEach((el, i) => {
      el.classList.toggle('active', i <= n - 1);
    });
    window.scrollTo({ top: document.getElementById('bookingApp').offsetTop - 20, behavior: 'smooth' });
  }

  // ---------- Handle a cancellation link (?cancel=TOKEN) ----------
  const params = new URLSearchParams(location.search);
  const cancelToken = params.get('cancel');
  if (cancelToken) {
    document.getElementById('bookingApp').hidden = true;
    const cancelView = document.getElementById('cancelView');
    cancelView.hidden = false;
    document.getElementById('confirmCancelBtn').addEventListener('click', async () => {
      const btn = document.getElementById('confirmCancelBtn');
      btn.disabled = true;
      btn.textContent = 'Bezig...';
      const { error } = await supabase.rpc('cancel_booking', { p_cancel_token: cancelToken });
      if (error) {
        cancelView.querySelector('.cancel-result').textContent =
          error.message.includes('TE_LAAT_OM_TE_ANNULEREN')
            ? 'Annuleren kan helaas niet meer zo kort van tevoren. Bel of app ons als het echt niet lukt.'
            : 'Deze afspraak is al geannuleerd of bestaat niet (meer).';
      } else {
        cancelView.querySelector('.cancel-result').textContent = 'Je afspraak is geannuleerd. Tot een volgende keer!';
      }
      btn.hidden = true;
    });
    return; // don't initialize the booking flow on top of the cancel view
  }

  // ---------- Step 1: services ----------
  async function loadServices() {
    const { data, error } = await supabase
      .from('services')
      .select('id, name, duration_minutes, price_cents, price_is_from')
      .eq('active', true)
      .order('sort_order');
    const list = document.getElementById('serviceList');
    if (error || !data) {
      list.innerHTML = '<p>Kan diensten niet laden. Probeer het later opnieuw.</p>';
      return;
    }
    list.innerHTML = '';
    data.forEach((s) => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'service-pick';
      el.innerHTML = `
        <span class="name">${s.name}</span>
        <span class="dur">${s.duration_minutes} min</span>
        <span class="price">${s.price_is_from ? 'vanaf ' : ''}${euro(s.price_cents)}</span>`;
      el.addEventListener('click', () => {
        state.service = s;
        document.getElementById('chosenServiceLabel').textContent = `${s.name} · ${s.duration_minutes} min`;
        buildDayPicker();
        showStep(2);
      });
      list.appendChild(el);
    });
  }

  // ---------- Step 2: day picker ----------
  function buildDayPicker() {
    const grid = document.getElementById('dayGrid');
    grid.innerHTML = '<p class="muted">Dagen laden...</p>';
    const windowDays = 28; // mirrors settings.booking_window_days default; real limit is enforced server-side regardless
    const today = new Date();
    const buttons = [];
    for (let i = 0; i < windowDays; i++) {
      const d = new Date(today);
      d.setDate(d.getDate() + i);
      const iso = d.toISOString().slice(0, 10);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'day-pick';
      btn.innerHTML = `<span class="dow">${dayNames[d.getDay()].slice(0, 2)}</span><span class="num">${d.getDate()}</span><span class="mon">${monthNames[d.getMonth()]}</span>`;
      btn.addEventListener('click', () => selectDay(iso, btn));
      buttons.push(btn);
      grid.appendChild(btn);
    }
    grid.innerHTML = '';
    buttons.forEach((b) => grid.appendChild(b));
  }

  async function selectDay(iso, btnEl) {
    document.querySelectorAll('.day-pick').forEach((b) => b.classList.remove('selected'));
    btnEl.classList.add('selected');
    state.date = iso;
    document.getElementById('timeGrid').innerHTML = '<p class="muted">Tijden laden...</p>';
    showStep(3);

    const { data, error } = await supabase.rpc('get_available_slots', {
      p_service_id: state.service.id,
      p_date: iso
    });
    const grid = document.getElementById('timeGrid');
    grid.innerHTML = '';
    if (error) {
      grid.innerHTML = '<p>Kan tijden niet laden. Probeer een andere dag.</p>';
      return;
    }
    if (!data || data.length === 0) {
      grid.innerHTML = '<p class="muted">Geen vrije tijden op deze dag. Kies een andere dag.</p>';
      return;
    }
    data.forEach((row) => {
      const t = new Date(row.slot_start);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'time-pick';
      btn.textContent = t.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
      btn.addEventListener('click', () => {
        document.querySelectorAll('.time-pick').forEach((b) => b.classList.remove('selected'));
        btn.classList.add('selected');
        state.slot = row.slot_start;
        showStep(4);
      });
      grid.appendChild(btn);
    });
  }

  // ---------- Step 4 -> 5: submit booking ----------
  document.getElementById('bookingForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const submitBtn = form.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Bezig met boeken...';

    const { data, error } = await supabase.rpc('create_booking', {
      p_service_id: state.service.id,
      p_starts_at: state.slot,
      p_customer_name: form.naam.value,
      p_customer_phone: form.telefoon.value,
      p_customer_email: form.email.value || null,
      p_note: form.opmerking.value || null
    });

    submitBtn.disabled = false;
    submitBtn.textContent = 'Bevestig afspraak';

    if (error) {
      const msg = error.message || '';
      const box = document.getElementById('bookingError');
      if (msg.includes('SLOT_NIET_BESCHIKBAAR')) {
        box.textContent = 'Deze tijd is net door iemand anders geboekt. Kies een andere tijd.';
        box.hidden = false;
        selectDay(state.date, document.querySelector('.day-pick.selected'));
        showStep(3);
      } else if (msg.includes('TE_LAAT')) {
        box.textContent = 'Deze tijd is te dichtbij, kies een moment verder in de toekomst.';
        box.hidden = false;
      } else {
        box.textContent = 'Boeken is niet gelukt. Probeer het opnieuw of bel ons.';
        box.hidden = false;
      }
      return;
    }

    const booking = data[0];
    const start = new Date(booking.starts_at);
    document.getElementById('confirmSummary').innerHTML = `
      <div class="row"><b>Dienst</b> ${state.service.name}</div>
      <div class="row"><b>Wanneer</b> ${start.toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' })} om ${start.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })}</div>
      <div class="row"><b>Adres</b> Belvedereweg 3B, 3762 EE Soest</div>
      <div class="row"><b>Annuleren</b> <a href="?cancel=${booking.cancel_token}">klik hier</a> (tot enkele uren vooraf)</div>`;
    showStep(5);
  });

  loadServices();
})();
