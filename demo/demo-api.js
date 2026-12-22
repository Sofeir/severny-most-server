/* Демо-кабинет без сервера (GitHub Pages): подменяет fetch('/api/...') и хранит данные в localStorage браузера.
   Повторяет правила server.js: статусы, проверки при смене статуса, права мастера и администратора.
   Письма не отправляются, пароли лежат открытым текстом: это только демо, настоящий вход живёт на сервере. */
(() => {
  const KEY = 'sm_demo_v2', HOUR = 36e5, DAY = 24 * HOUR;
  const STATUS = { new: 'Принята', quote: 'Оценена, ждёт согласия', work: 'В ремонте', ready: 'Готово, можно забирать', done: 'Выдано', cancel: 'Отменена' };
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const normPhone = v => { let d = String(v || '').replace(/\D/g, ''); if (d[0] === '8') d = '7' + d.slice(1); return d.length === 11 && d[0] === '7' ? '+' + d : null; };
  const clip = (v, n) => String(v ?? '').trim().slice(0, n);
  const DEMO_ACCOUNTS = [
    { login: 'клиент', role: 'client', title: 'Клиент', hint: 'свои заявки и линия ремонта' },
    { login: 'мастер', role: 'master', title: 'Мастер', hint: 'очередь и работа с заявками' },
    { login: 'приёмщик', role: 'reception', title: 'Приёмщик', hint: 'приём, выдача и распределение' },
    { login: 'админ', role: 'admin', title: 'Администратор', hint: 'все заявки и распределение' },
  ];

  function seed() {
    const t0 = Date.now(), at = h => Math.round(t0 - h * HOUR);
    const users = [], orders = [], events = [];
    const person = (login, email, name, phone, role, pass) => { const u = { id: users.length + 1, login, email, name, phone, role, pass, confirmed: true }; users.push(u); return u.id; };
    const cl = person('клиент', 'klient@demo.test', 'Ирина Соколова', '+79122223344', 'client', '1234');
    const m1 = person('мастер', 'master@demo.test', 'Дмитрий Орлов', '+79123334455', 'master', '1234');
    person('админ', 'admin@demo.test', 'Алексей Северов', '+79124445566', 'admin', '1234');
    person('приёмщик', 'priem@demo.test', 'Ольга Белова', '+79126667788', 'reception', '1234');
    const m2 = person(null, 'master2@demo.test', 'Руслан Гарипов', '', 'master', null);
    const others = ['Игорь Лебедев', 'Олеся Мартынова', 'Павел Громов', 'Наталья Ким', 'Сергей Дроздов', 'Елена Фомина', 'Артём Беляев']
      .map((n, i) => person(null, `client${i + 1}@demo.test`, n, `+7912555${String(1000 + i * 111).slice(0, 4)}`, 'client', null));
    /* steps: [статус, сколько часов назад]; eta: через сколько часов обещана готовность */
    const add = (uid, device, problem, steps, master, eta, note = '', x = {}) => {
      const last = steps[steps.length - 1];
      orders.push({ id: 1001 + orders.length, user_id: uid, device, problem, status: last[0], note, client_note: x.say || '', price: x.price ?? null, cost: x.cost ?? null,
        master_id: master, eta: eta == null ? null : at(-eta), created_at: at(steps[0][1]), updated_at: at(last[1]) });
      for (const [st, ago] of steps) events.push({ order_id: 1001 + orders.length - 1, status: st, at: at(ago) });
    };
    add(cl, 'iPhone 13', 'Разбит экран, сенсор не отвечает', [['new', 72], ['work', 50], ['ready', 3]], m1, null, 'Дисплей заменён, ждёт выдачи', { price: 12500, cost: 7800, say: 'Заменили дисплей, проверили Face ID и камеры. Гарантия 3 месяца.' });
    add(cl, 'MacBook Air M1', 'Не включается после залива', [['new', 50], ['work', 26]], m1, 48, 'Плата в ультразвуковой ванне, ждём диагностику после сушки', { say: 'Чистим плату после залива, после сушки скажем, что с ней.' });
    add(cl, 'Samsung Galaxy S21', 'Быстро разряжается', [['new', 0.4]], null, null);
    add(cl, 'PlayStation 5', 'Шумит и сильно греется', [['new', 290], ['work', 280], ['ready', 218], ['done', 192]], m2, null, '', { price: 6500, cost: 1200, say: 'Почистили, заменили термопасту.' });
    add(others[0], 'Lenovo ThinkPad T14', 'Замена SSD и чистка от пыли', [['new', 80], ['work', 60]], m1, -26, 'Ждём SSD от поставщика, задержка', { price: 8900, cost: 5400 });
    add(others[1], 'iPad Air', 'Не заряжается', [['new', 28], ['work', 22], ['ready', 2]], m2, null, '', { price: 5400, cost: 2900, say: 'Заменили разъём зарядки.' });
    add(others[2], 'Xiaomi Redmi Note 12', 'Не видит SIM-карту', [['new', 40]], null, null);
    add(others[3], 'ASUS ROG Strix', 'Перегрев, выключается в играх', [['new', 40], ['work', 16]], m2, 6, 'Нужна термопаста и новая подушка вентилятора', { price: 4200, cost: 1800 });
    add(others[4], 'Apple Watch 7', 'Замена аккумулятора', [['new', 140], ['work', 120], ['ready', 100], ['done', 90]], m1, null, '', { price: 4900, cost: 2600 });
    add(others[5], 'HP LaserJet', 'Не захватывает бумагу', [['new', 100], ['cancel', 80]], null, null, 'Клиент отказался: дешевле купить новый');
    add(others[6], 'iPhone 12', 'Не работает Face ID', [['new', 2.5]], null, null);
    add(others[2], 'Honor 90', 'Не работает динамик', [['new', 20], ['work', 15]], m1, 30, '', { price: 3200 });
    return { users, orders, events, sid: null };
  }

  let S;
  try { S = JSON.parse(localStorage.getItem(KEY)); } catch { S = null; }
  if (!S || !S.users) S = seed();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch { /* приватный режим: данные живут до закрытия вкладки */ } };
  save();

  const pub = u => ({ id: u.id, login: u.login || '', email: u.email, name: u.name, phone: u.phone, role: u.role });
  const cur = () => S.users.find(u => u.id === S.sid);
  const nameOf = id => { const m = S.users.find(u => u.id === id); return m ? (m.name || m.email) : null; };
  const steps = id => S.events.filter(e => e.order_id === id).sort((a, b) => a.at - b.at).map(({ status, at }) => ({ status, at }));
  const reply = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json' } });
  const fail = (code, error) => reply(code, { ok: false, error });
  const ok = obj => reply(200, { ok: true, ...obj });
  const staffOnly = () => { const u = cur(); return !u ? fail(401, 'Нужно войти') : u.role === 'client' ? fail(403, 'Нет доступа') : null; };

  const api = {
    'GET /api/demo': () => ok({ accounts: DEMO_ACCOUNTS }),
    /* форма главной страницы (она на том же адресе и видит тот же localStorage): заявка падает демо-клиенту «клиент» (id 1),
       а имя и телефон из формы показываются мастеру и админу */
    'POST /api/orders': b => {
      const phone = normPhone(b.phone);
      if (!phone) return fail(400, 'Проверьте номер телефона');
      if (!b.agree) return fail(400, 'Нужно согласие на обработку данных');
      const t = Date.now(), id = Math.max(1000, ...S.orders.map(o => o.id)) + 1;
      S.orders.push({ id, user_id: 1, device: clip(b.device, 60) || 'Другое', problem: clip(b.problem, 200), status: 'new', note: '', client_note: '', price: null, cost: null,
        master_id: null, eta: null, created_at: t, updated_at: t, name: clip(b.name, 60), phone });
      S.events.push({ order_id: id, status: 'new', at: t });
      save(); return ok({ id, claim: '', needPassword: false, email: '' });
    },
    'GET /api/me': () => {
      const u = cur(); if (!u) return fail(401, 'Нужно войти');
      const orders = S.orders.filter(o => o.user_id === u.id).sort((a, b) => b.id - a.id)
        .map(o => ({ id: o.id, device: o.device, problem: o.problem, status: o.status, eta: o.eta, price: o.price, client_note: o.client_note, created_at: o.created_at, updated_at: o.updated_at,
          master: nameOf(o.master_id), statusText: STATUS[o.status], steps: steps(o.id) }));
      return ok({ user: pub(u), statuses: STATUS, orders, demo: true });
    },
    'POST /api/login': b => {
      const key = clip(b.login ?? b.email, 120).toLowerCase();
      const u = S.users.find(x => x.email === key || (x.login && x.login === key));
      if (!u || !u.pass || u.pass !== String(b.password || '')) return fail(401, 'Неверный логин или пароль');
      S.sid = u.id; save(); return ok({});
    },
    'POST /api/logout': () => { S.sid = null; save(); return ok({}); },
    'POST /api/forgot': () => ok({}),
    'POST /api/profile': b => {
      const u = cur(); if (!u) return fail(401, 'Нужно войти');
      const name = clip(b.name, 60), phone = b.phone ? normPhone(b.phone) : '';
      if (phone === null) return fail(400, 'Проверьте номер телефона');
      const login = b.login === undefined ? (u.login || '') : clip(b.login, 30).toLowerCase();
      const email = b.email === undefined ? u.email : clip(b.email, 120).toLowerCase();
      if (login !== (u.login || '') || email !== u.email) {
        if (!EMAIL_RE.test(email)) return fail(400, 'Проверьте почту');
        if (login && (login.length < 3 || /[\s@]/.test(login))) return fail(400, 'Логин: от 3 символов, без пробелов и @');
        if (u.role !== 'client' && !login) return fail(400, 'У сотрудника логин обязателен');
        if (String(b.current || '') !== u.pass) return fail(403, 'Чтобы сменить логин или почту, введите текущий пароль');
        if (email !== u.email && S.users.some(x => x.email === email && x.id !== u.id)) return fail(409, 'Эта почта уже занята');
        if (login && login !== u.login && S.users.some(x => (x.login === login || x.email === login) && x.id !== u.id)) return fail(409, 'Этот логин уже занят');
      }
      Object.assign(u, { name, phone, login: login || null, email });
      save(); return ok({ user: pub(u), mailed: false });
    },
    'POST /api/password': b => {
      const u = cur(); if (!u) return fail(401, 'Нужно войти');
      const pw = String(b.password || '');
      if (String(b.current || '') !== u.pass) return fail(403, 'Текущий пароль не подошёл');
      if (pw.length < 8 || pw.length > 100) return fail(400, 'Новый пароль: от 8 символов');
      u.pass = pw; save(); return ok({});
    },
    'GET /api/staff/orders': () => {
      const bad = staffOnly(); if (bad) return bad;
      const orders = S.orders.map(o => { const c = S.users.find(x => x.id === o.user_id);
        return { id: o.id, device: o.device, problem: o.problem, status: o.status, note: o.note, client_note: o.client_note, eta: o.eta, price: o.price, cost: o.cost, master_id: o.master_id,
          created_at: o.created_at, updated_at: o.updated_at, master: nameOf(o.master_id), name: o.name || c.name, phone: o.phone || c.phone, email: c.email, confirmed: !!c.confirmed, statusText: STATUS[o.status] }; })
        .sort((a, b) => (['done', 'cancel'].includes(a.status) - ['done', 'cancel'].includes(b.status)) || b.id - a.id).slice(0, 300);
      const masters = S.users.filter(u => ['master', 'reception', 'admin'].includes(u.role)).map(({ id, name, email, role }) => ({ id, name, email, role }))
        .sort((a, b) => (a.role === 'admin') - (b.role === 'admin') || String(a.name).localeCompare(b.name, 'ru'));
      return ok({ user: pub(cur()), statuses: STATUS, orders, masters, demo: true });
    },
    'GET /api/staff/report': () => {
      const bad = staffOnly(); if (bad) return bad;
      if (cur().role !== 'admin') return fail(403, 'Отчёты видит только администратор');
      return ok({ rows: S.orders.filter(o => o.status === 'done').map(o => ({ id: o.id, price: o.price, cost: o.cost, master: nameOf(o.master_id),
        at: steps(o.id).filter(s => s.status === 'done').pop()?.at ?? o.updated_at })) });
    },
    'POST /api/staff/order': b => {
      const bad = staffOnly(); if (bad) return bad;
      const u = cur(), admin = u.role === 'admin', rec = u.role === 'reception', o = S.orders.find(x => x.id === (+b.id || 0));
      if (!o) return fail(404, 'Заявка не найдена');
      if (!admin && !rec && o.master_id && o.master_id !== u.id) return fail(403, 'Заявка закреплена за другим мастером');
      if (b.status !== undefined && !STATUS[b.status]) return fail(400, 'Неизвестный статус');
      const status = b.status ?? o.status, note = b.note === undefined ? o.note : clip(b.note, 500);
      if (rec && status !== o.status && (status === 'quote' || status === 'ready')) return fail(403, 'Оценку и готовность отмечает мастер');
      let master = o.master_id;
      if (b.master_id !== undefined) {
        master = b.master_id ? +b.master_id : null;
        if (master && !S.users.some(x => x.id === master && ['master', 'admin'].includes(x.role))) return fail(400, 'Нет такого мастера');
        if (!admin && !rec && master && master !== u.id) return fail(403, 'Назначать других может администратор или приёмщик');
      } else if (!master && !admin && !rec && status !== 'new' && status !== 'cancel') master = u.id;
      let eta = o.eta;
      if (b.eta !== undefined) { eta = b.eta ? Number(b.eta) : null; if (eta !== null && !(eta > 0 && eta < 4e12)) return fail(400, 'Проверьте дату'); }
      const money = (k, c) => { if (b[k] === undefined) return c; if (b[k] === null || b[k] === '') return null; const n = Number(b[k]); return Number.isInteger(n) && n >= 0 && n <= 1e7 ? n : NaN; };
      const price = money('price', o.price), cost = money('cost', o.cost);
      if (Number.isNaN(price) || Number.isNaN(cost)) return fail(400, 'Сумма: целое число рублей');
      if (rec && (price !== o.price || cost !== o.cost)) return fail(403, 'Суммы ставит мастер');
      const client_note = b.client_note === undefined ? o.client_note : clip(b.client_note, 500);
      if (status !== o.status) {
        if (status === 'quote' && !price) return fail(400, 'Укажите цену для клиента');
        if (status === 'quote' && !eta) return fail(400, 'Укажите срок готовности');
        if (status === 'work' && (o.status === 'new' || o.status === 'quote') && b.received !== true) return fail(400, 'Отметьте, что клиент согласен и устройство у нас');
        if (status === 'ready' && !price) return fail(400, 'Укажите итоговую сумму для клиента');
        if (status === 'done' && b.returned !== true) return fail(400, 'Отметьте, что устройство передано клиенту');
        if (status === 'work' && !eta) eta = Date.now() + 3 * DAY;
      }
      const t = Date.now();
      Object.assign(o, { status, note, client_note, master_id: master, eta, price, cost, updated_at: t });
      if (status !== S.events.filter(e => e.order_id === o.id).sort((a, b) => a.at - b.at).pop()?.status) S.events.push({ order_id: o.id, status, at: t });
      save();
      return ok({ status, statusText: STATUS[status], note, client_note, eta, price, cost, master_id: master, master: nameOf(master), updated_at: t });
    },
  };

  const real = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const path = typeof input === 'string' ? input : input.url;
    if (!path.startsWith('/api/')) return real(input, init);
    const h = api[`${(init.method || 'GET').toUpperCase()} ${path}`];
    if (!h) return Promise.resolve(fail(404, 'Не найдено'));
    let b = {}; try { b = init.body ? JSON.parse(init.body) : {}; } catch { /* пустое тело */ }
    return Promise.resolve(h(b));
  };

  /* плашка: честно говорим, что это демо */
  if (!location.pathname.includes('/cabinet')) return;   // на главной страницы плашка не нужна, там нужен только fetch
  document.addEventListener('DOMContentLoaded', () => {
    const bar = document.createElement('div');
    bar.setAttribute('role', 'note');
    bar.style.cssText = 'display:flex;flex-wrap:wrap;gap:.5rem 1rem;align-items:center;justify-content:center;margin:-1rem -1rem 1rem;padding:.5rem 1rem;background:var(--blue-100);color:var(--blue-800);font-size:.875rem;line-height:1.25rem;text-align:center';
    bar.innerHTML = '<span>Демо: данные хранятся только в вашем браузере, письма не уходят, мастерам ничего не приходит.</span>';
    const btn = document.createElement('button');
    btn.type = 'button'; btn.textContent = 'Сбросить демо';
    btn.style.cssText = 'padding:.25rem .75rem;border-radius:999px;background:#fff;color:var(--blue-700);font-weight:600;font-size:.75rem;line-height:1rem;border:0;cursor:pointer';
    btn.onclick = () => { localStorage.removeItem(KEY); location.reload(); };
    bar.append(btn);
    document.body.prepend(bar);
  });
})();
