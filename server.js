'use strict';
/* Сервер «Северного моста»: заявки, профили клиентов, вход по паролю. Без внешних пакетов, нужен Node.js 22+.
   Запуск: node server.js  → http://localhost:3000 (сайт из папки ../сайт отдаётся тут же, куки работают без CORS). */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 3000;
const BASE = process.env.BASE_URL || `http://localhost:${PORT}`;
const SECURE = BASE.startsWith('https');
const SITE = path.join(__dirname, '..', 'сайт');
const PAGES = path.join(__dirname, 'pages');
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';   // за Caddy/nginx: адрес клиента берём из X-Forwarded-For
const OUTBOX = process.env.OUTBOX_DIR || path.join(__dirname, 'outbox');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(OUTBOX, { recursive: true });

const db = new DatabaseSync(path.join(DATA, 'sm.db'));
db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT DEFAULT '', phone TEXT DEFAULT '',
  role TEXT NOT NULL DEFAULT 'client',            -- client | master (старое staff) | reception | admin
  pass TEXT, confirmed_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  device TEXT NOT NULL, problem TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new',             -- new | quote | work | ready | done | cancel
  claim_hash TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tokens(
  hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, expires_at INTEGER NOT NULL);   -- confirm | reset, одноразовые
CREATE TABLE IF NOT EXISTS sessions(
  hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL);
`);
/* заметка сотрудника: колонка добавлена позже, старые базы дополняем */
if (!db.prepare('PRAGMA table_info(orders)').all().some(c => c.name === 'note')) db.exec(`ALTER TABLE orders ADD COLUMN note TEXT NOT NULL DEFAULT ''`);
if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'reminded_at')) db.exec('ALTER TABLE users ADD COLUMN reminded_at INTEGER');
/* логин (запасной вход вместе с почтой), мастер заявки, обещанная дата, история статусов для линии в кабинете */
if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'login')) db.exec('ALTER TABLE users ADD COLUMN login TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_login ON users(login)');
if (!db.prepare('PRAGMA table_info(orders)').all().some(c => c.name === 'master_id')) db.exec('ALTER TABLE orders ADD COLUMN master_id INTEGER REFERENCES users(id)');
if (!db.prepare('PRAGMA table_info(orders)').all().some(c => c.name === 'eta')) db.exec('ALTER TABLE orders ADD COLUMN eta INTEGER');
/* цена для клиента, закупка (внутренняя), комментарий, который видит клиент */
for (const [c, def] of [['price', 'INTEGER'], ['cost', 'INTEGER'], ['client_note', `TEXT NOT NULL DEFAULT ''`]])
  if (!db.prepare('PRAGMA table_info(orders)').all().some(x => x.name === c)) db.exec(`ALTER TABLE orders ADD COLUMN ${c} ${def}`);
db.exec('CREATE TABLE IF NOT EXISTS events(order_id INTEGER NOT NULL REFERENCES orders(id), status TEXT NOT NULL, at INTEGER NOT NULL)');

const now = () => Date.now();
const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const rnd = () => crypto.randomBytes(32).toString('hex');
/* shortcut: scryptSync блокирует поток на ~50 мс; при нагрузке перейти на асинхронный crypto.scrypt */
const hashPw = pw => { const s = crypto.randomBytes(16); return s.toString('hex') + ':' + crypto.scryptSync(pw, s, 64).toString('hex'); };
const DUMMY = hashPw('x');
const checkPw = (pw, st) => {
  const [s, h] = (st || DUMMY).split(':');
  const ok = crypto.timingSafeEqual(crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64), Buffer.from(h, 'hex'));
  return !!st && ok;
};

/* Письма. Без SMTP_HOST кладём в папку outbox и в консоль (для теста).
   С SMTP_HOST шлём по SMTP: SMTP_HOST, SMTP_PORT (465), SMTP_USER, SMTP_PASS, MAIL_FROM (по умолчанию SMTP_USER).
   Порт 465 = сразу TLS. SMTP_TLS=0 отключает TLS: только для проверки на своём компьютере.
   shortcut: нет очереди и повторов, при сбое письмо остаётся файлом в outbox; при росте нагрузки взять почтовый сервис с API. */
const SMTP = process.env.SMTP_HOST ? {
  host: process.env.SMTP_HOST, port: +process.env.SMTP_PORT || 465, tls: process.env.SMTP_TLS !== '0',
  user: process.env.SMTP_USER || '', pass: process.env.SMTP_PASS || '', from: process.env.MAIL_FROM || process.env.SMTP_USER || '',
} : null;
if (SMTP && !SMTP.from) { console.error('SMTP_HOST задан, но нет MAIL_FROM или SMTP_USER'); process.exit(1); }

const b64 = (s, wrap) => { const x = Buffer.from(s).toString('base64'); return wrap ? x.replace(/.{76}(?=.)/g, '$&\r\n') : x; };
function smtpSend(to, subject, text) {
  if (/[<>\s]/.test(to) || /[\r\n]/.test(SMTP.from)) return Promise.reject(new Error('плохой адрес'));
  const addr = SMTP.from.replace(/^.*<(.+)>$/, '$1');
  const msg = [`From: ${SMTP.from}`, `To: ${to}`, `Subject: =?UTF-8?B?${b64(subject)}?=`, `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${rnd().slice(0, 24)}@${addr.split('@')[1] || 'localhost'}>`, 'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64(text, true)].join('\r\n');
  return new Promise((ok, no) => {
    const s = (SMTP.tls ? require('node:tls').connect : require('node:net').connect)({ host: SMTP.host, port: SMTP.port, servername: SMTP.host });
    let buf = '', wait = null, done = false;
    const end = e => { if (done) return; done = true; clearTimeout(timer); s.destroy(); e ? no(e) : ok(); };
    const timer = setTimeout(() => end(new Error('SMTP: таймаут')), 20000);
    s.on('error', end); s.on('close', () => end(new Error('SMTP: соединение закрыто')));
    s.on('data', d => {
      buf += d;
      const last = buf.trimEnd().split(/\r?\n/).pop();           // ответ целый, когда последняя строка «250 …», а не «250-…»
      if (wait && buf.endsWith('\n') && /^\d{3}( |$)/.test(last)) { const w = wait; wait = null; buf = ''; w(last); }
    });
    const reply = code => new Promise((res, rej) => { wait = last => last.startsWith(code) ? res(last) : rej(new Error('SMTP: ' + last)); });
    const cmd = async (line, code) => { const p = reply(code); s.write(line + '\r\n'); return p; };
    (async () => {
      await reply('220');
      await cmd('EHLO ' + (addr.split('@')[1] || 'localhost'), '250');
      if (SMTP.user) await cmd('AUTH PLAIN ' + b64(`\0${SMTP.user}\0${SMTP.pass}`), '235');
      await cmd(`MAIL FROM:<${addr}>`, '250');
      await cmd(`RCPT TO:<${to}>`, '25');
      await cmd('DATA', '354');
      await cmd(msg + '\r\n.', '250');
      s.write('QUIT\r\n'); end();
    })().catch(end);
  });
}

function sendMail(to, subject, text) {
  const file = () => {
    const f = path.join(OUTBOX, `${new Date().toISOString().replace(/[:.]/g, '-')}_${to.replace(/[^\w.@-]/g, '_')}.txt`);
    fs.writeFileSync(f, `Кому: ${to}\nТема: ${subject}\n\n${text}\n`);
  };
  if (!SMTP) { file(); console.log(`\n[письмо] ${to}: ${subject}\n${text}\n`); return; }
  return smtpSend(to, subject, text).then(() => console.log(`[письмо отправлено] ${to}: ${subject}`))
    .catch(e => { console.error(`[письмо НЕ ушло] ${to}: ${subject}: ${e.message}`); file(); });
}

/* ограничение частоты: ключ → метки времени */
const hits = new Map();
function limited(key, max, windowMs) {
  const t = now(), a = (hits.get(key) || []).filter(x => t - x < windowMs);
  if (a.length >= max) { hits.set(key, a); return true; }
  a.push(t); hits.set(key, a); return false;
}
setInterval(() => { const t = now(); for (const [k, a] of hits) if (!a.some(x => t - x < DAY)) hits.delete(k); }, HOUR).unref();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normPhone = v => { let d = String(v || '').replace(/\D/g, ''); if (d[0] === '8') d = '7' + d.slice(1); return d.length === 11 && d[0] === '7' ? '+' + d : null; };
const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const STATUS = { new: 'Принята', quote: 'Оценена, ждёт согласия', work: 'В ремонте', ready: 'Готово, можно забирать', done: 'Выдано', cancel: 'Отменена' };
const publicUser = u => ({ id: u.id, login: u.login || '', email: u.email, name: u.name, phone: u.phone, role: u.role === 'staff' ? 'master' : u.role });

/* Демо-режим: node server.js --demo (или DEMO=1). Заводит четыре тестовых профиля с паролем 1234 и пример заявок.
   Пароль короче 8 символов и известен всем: на боевом сервере (BASE_URL с https) демо не запускается. */
const DEMO = process.argv.includes('--demo') || process.env.DEMO === '1';
if (DEMO && SECURE) { console.error('Демо-режим нельзя включать на боевом сервере (BASE_URL с https).'); process.exit(1); }
const DEMO_ACCOUNTS = [
  { login: 'клиент', role: 'client', title: 'Клиент', hint: 'свои заявки и линия ремонта' },
  { login: 'мастер', role: 'master', title: 'Мастер', hint: 'очередь и работа с заявками' },
  { login: 'приёмщик', role: 'reception', title: 'Приёмщик', hint: 'приём, выдача и распределение' },
  { login: 'админ', role: 'admin', title: 'Администратор', hint: 'все заявки и распределение' },
];

function makeToken(userId, kind, ttl) {
  db.prepare('DELETE FROM tokens WHERE user_id=? AND kind=?').run(userId, kind);
  const t = rnd();
  db.prepare('INSERT INTO tokens(hash,user_id,kind,expires_at) VALUES(?,?,?,?)').run(sha(t), userId, kind, now() + ttl);
  return t;
}
function mailConfirm(user, again) {
  const t = makeToken(user.id, 'confirm', DAY);
  return sendMail(user.email, again ? 'Северный мост: напоминание, подтвердите почту' : 'Северный мост: подтвердите почту и задайте пароль',
    `Здравствуйте${user.name ? ', ' + user.name : ''}!\n\nМы приняли вашу заявку${again ? ', но почта ещё не подтверждена' : ''}. Чтобы следить за ремонтом, подтвердите почту и придумайте пароль:\n${BASE}/set-password?token=${t}\n\nСсылка действует 24 часа. Если вы ничего не оставляли, просто проигнорируйте письмо.`);
}
function mailReset(user) {
  const t = makeToken(user.id, 'reset', HOUR);
  return sendMail(user.email, 'Северный мост: восстановление пароля',
    `Чтобы задать новый пароль, перейдите по ссылке:\n${BASE}/set-password?token=${t}\n\nСсылка действует 1 час. Если вы не запрашивали, проигнорируйте письмо.`);
}

function upsertUser(email, name, phone) {
  let u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!u) {
    const r = db.prepare('INSERT INTO users(email,name,phone,created_at) VALUES(?,?,?,?)').run(email, name, phone, now());
    return db.prepare('SELECT * FROM users WHERE id=?').get(r.lastInsertRowid);
  }
  if (!u.name && name) db.prepare('UPDATE users SET name=? WHERE id=?').run(name, u.id);
  if (!u.phone && phone) db.prepare('UPDATE users SET phone=? WHERE id=?').run(phone, u.id);
  return db.prepare('SELECT * FROM users WHERE id=?').get(u.id);
}

function parseCookies(req) {
  const o = {};
  for (const p of (req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }
  return o;
}
function sessionUser(req) {
  const sid = parseCookies(req).sm_sid;
  if (!sid) return null;
  return db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires_at>?').get(sha(sid), now()) || null;
}
function startSession(res, userId) {
  const sid = rnd();
  db.prepare('INSERT INTO sessions(hash,user_id,expires_at) VALUES(?,?,?)').run(sha(sid), userId, now() + 30 * DAY);
  res.setHeader('Set-Cookie', `sm_sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${SECURE ? '; Secure' : ''}`);
}

function body(req) {
  return new Promise((ok, no) => {
    // Чужой сайт не может отправить application/json без проверки CORS: это закрывает CSRF, в том числе подмену входа.
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return no(Object.assign(new Error('type'), { code: 415 }));
    let n = 0; const ch = [];
    req.on('data', c => { n += c.length; if (n > 20000) { no(Object.assign(new Error('big'), { code: 413 })); req.destroy(); } else ch.push(c); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(ch).toString() || '{}')); } catch { no(Object.assign(new Error('json'), { code: 400 })); } });
    req.on('error', no);
  });
}
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const fail = (res, code, error) => send(res, code, { ok: false, error });

const api = {
  /* новая заявка с сайта */
  async 'POST /api/orders'(req, res, ip) {
    if (limited('ord:' + ip, 10, HOUR)) return fail(res, 429, 'Слишком много заявок. Позвоните нам: +7 902 267 11 20');
    const b = await body(req);
    const phone = normPhone(b.phone), email = clip(b.email, 120).toLowerCase();
    if (!phone) return fail(res, 400, 'Проверьте номер телефона');
    if (!EMAIL_RE.test(email)) return fail(res, 400, 'Проверьте почту: нужен адрес вида name@mail.ru');
    if (!b.agree) return fail(res, 400, 'Нужно согласие на обработку данных');
    const device = clip(b.device, 60) || 'Другое', problem = clip(b.problem, 200), name = clip(b.name, 60);
    const user = upsertUser(email, name, phone);
    const claim = rnd(), t = now();
    const r = db.prepare('INSERT INTO orders(id,user_id,device,problem,claim_hash,created_at,updated_at) VALUES((SELECT COALESCE(MAX(id),1000)+1 FROM orders),?,?,?,?,?,?)')
      .run(user.id, device, problem, sha(claim), t, t);
    const id = Number(db.prepare('SELECT id FROM orders WHERE rowid=?').get(r.lastInsertRowid).id);
    db.prepare('INSERT INTO events(order_id,status,at) VALUES(?,?,?)').run(id, 'new', t);
    const needPassword = !user.pass;
    if (needPassword) mailConfirm(user);
    else sendMail(user.email, `Северный мост: заявка № ${id} принята`, `Заявка № ${id} (${device}) принята. Следить за ремонтом можно в кабинете: ${BASE}/cabinet`);
    send(res, 200, { ok: true, id, claim, needPassword, email });
  },

  /* исправить почту сразу после заявки (опечатка), пока профиль не подтверждён */
  async 'POST /api/fix-email'(req, res, ip) {
    if (limited('fix:' + ip, 10, HOUR)) return fail(res, 429, 'Слишком много попыток. Позвоните нам: +7 902 267 11 20');
    const b = await body(req), email = clip(b.email, 120).toLowerCase();
    if (!EMAIL_RE.test(email)) return fail(res, 400, 'Проверьте почту: нужен адрес вида name@mail.ru');
    const o = db.prepare('SELECT o.*, u.confirmed_at, u.name, u.phone FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?').get(+b.id || 0);
    if (!o || !b.claim || o.claim_hash !== sha(String(b.claim)) || o.confirmed_at) return fail(res, 403, 'Не удалось изменить почту');
    const old = o.user_id, user = upsertUser(email, o.name, o.phone);
    db.prepare('UPDATE orders SET user_id=?, updated_at=? WHERE id=?').run(user.id, now(), o.id);
    if (!db.prepare('SELECT 1 FROM orders WHERE user_id=?').get(old)) db.prepare('DELETE FROM users WHERE id=? AND confirmed_at IS NULL').run(old);
    if (!user.pass) mailConfirm(user);
    else sendMail(user.email, `Северный мост: заявка № ${o.id} принята`, `Заявка № ${o.id} принята. Кабинет: ${BASE}/cabinet`);
    send(res, 200, { ok: true, email });
  },

  /* страница set-password спрашивает, жива ли ссылка */
  async 'POST /api/token'(req, res) {
    const b = await body(req);
    const r = db.prepare('SELECT t.kind, u.email FROM tokens t JOIN users u ON u.id=t.user_id WHERE t.hash=? AND t.expires_at>?').get(sha(String(b.token || '')), now());
    if (!r) return fail(res, 410, 'Ссылка устарела или уже использована. Запросите новую на странице входа.');
    send(res, 200, { ok: true, kind: r.kind, email: r.email });
  },

  async 'POST /api/set-password'(req, res, ip) {
    if (limited('sp:' + ip, 20, HOUR)) return fail(res, 429, 'Слишком много попыток. Попробуйте позже.');
    const b = await body(req), pw = String(b.password || '');
    if (pw.length < 8 || pw.length > 100) return fail(res, 400, 'Пароль: от 8 символов');
    const tk = db.prepare('SELECT * FROM tokens WHERE hash=? AND expires_at>?').get(sha(String(b.token || '')), now());
    if (!tk) return fail(res, 410, 'Ссылка устарела или уже использована. Запросите новую на странице входа.');
    db.prepare('UPDATE users SET pass=?, confirmed_at=COALESCE(confirmed_at,?) WHERE id=?').run(hashPw(pw), now(), tk.user_id);
    db.prepare('DELETE FROM tokens WHERE user_id=?').run(tk.user_id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(tk.user_id);   // смена пароля выкидывает старые входы
    startSession(res, tk.user_id);
    send(res, 200, { ok: true });
  },

  async 'POST /api/login'(req, res, ip) {
    /* поле login принимает и почту, и короткий логин (у сотрудников и тестовых профилей) */
    const b = await body(req), email = clip(b.login ?? b.email, 120).toLowerCase();
    /* лимит на почту+IP, на IP и общий на аккаунт (выше, чтобы чужой не мог легко запереть вход владельцу) */
    if (limited('lg:' + email + '|' + ip, 10, 15 * MIN) || limited('lgip:' + ip, 30, 15 * MIN) || limited('lga:' + email, 50, 15 * MIN)) return fail(res, 429, 'Слишком много попыток входа. Подождите 15 минут или восстановите пароль.');
    const u = db.prepare('SELECT * FROM users WHERE email=? OR login=?').get(email, email);
    const ok = checkPw(String(b.password || ''), u && u.pass);
    if (!u || !ok) return fail(res, 401, 'Неверный логин или пароль');
    startSession(res, u.id);
    send(res, 200, { ok: true });
  },

  async 'POST /api/logout'(req, res) {
    const sid = parseCookies(req).sm_sid;
    if (sid) db.prepare('DELETE FROM sessions WHERE hash=?').run(sha(sid));
    res.setHeader('Set-Cookie', 'sm_sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    send(res, 200, { ok: true });
  },

  /* «забыл пароль» и повторное письмо: ответ всегда один, чтобы не выдавать, есть ли такая почта */
  async 'POST /api/forgot'(req, res, ip) {
    const b = await body(req), email = clip(b.email, 120).toLowerCase();
    if (limited('fg:' + ip, 10, HOUR) || limited('fg:' + email, 3, HOUR)) return fail(res, 429, 'Слишком много запросов. Попробуйте через час.');
    const u = EMAIL_RE.test(email) && db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (u) (u.pass ? mailReset : mailConfirm)(u);
    send(res, 200, { ok: true });
  },

  async 'GET /api/me'(req, res) {
    const u = sessionUser(req);
    if (!u) return fail(res, 401, 'Нужно войти');
    const ev = db.prepare('SELECT status,at FROM events WHERE order_id=? ORDER BY at, rowid');
    const orders = db.prepare('SELECT o.id,o.device,o.problem,o.status,o.eta,o.price,o.client_note,o.created_at,o.updated_at,COALESCE(NULLIF(m.name,\'\'),m.email) AS master FROM orders o LEFT JOIN users m ON m.id=o.master_id WHERE o.user_id=? ORDER BY o.id DESC').all(u.id)
      .map(o => ({ ...o, statusText: STATUS[o.status] || o.status, steps: ev.all(o.id) }));
    send(res, 200, { ok: true, user: publicUser(u), statuses: STATUS, orders, demo: DEMO });
  },

  /* имя, телефон, логин и почта в профиле; логин и почту меняем только по текущему паролю */
  async 'POST /api/profile'(req, res) {
    const u = sessionUser(req);
    if (!u) return fail(res, 401, 'Нужно войти');
    const b = await body(req), name = clip(b.name, 60), phone = b.phone ? normPhone(b.phone) : '';
    if (phone === null) return fail(res, 400, 'Проверьте номер телефона');
    const login = b.login === undefined ? (u.login || '') : clip(b.login, 30).toLowerCase();
    const email = b.email === undefined ? u.email : clip(b.email, 120).toLowerCase();
    const idChanged = login !== (u.login || '') || email !== u.email;
    if (idChanged) {
      if (limited('pw:' + u.id, 10, HOUR)) return fail(res, 429, 'Слишком много попыток. Попробуйте позже.');
      if (!EMAIL_RE.test(email)) return fail(res, 400, 'Проверьте почту');
      if (login && (login.length < 3 || /[\s@]/.test(login))) return fail(res, 400, 'Логин: от 3 символов, без пробелов и @');
      if (u.role !== 'client' && !login) return fail(res, 400, 'У сотрудника логин обязателен');
      if (!checkPw(String(b.current || ''), u.pass)) return fail(res, 403, 'Чтобы сменить логин или почту, введите текущий пароль');
      if (email !== u.email && db.prepare('SELECT 1 FROM users WHERE email=? AND id<>?').get(email, u.id)) return fail(res, 409, 'Эта почта уже занята');
      if (login && login !== u.login && db.prepare('SELECT 1 FROM users WHERE (login=? OR email=?) AND id<>?').get(login, login, u.id)) return fail(res, 409, 'Этот логин уже занят');
    }
    const confirmedAt = email !== u.email ? null : u.confirmed_at;
    db.prepare('UPDATE users SET name=?, phone=?, login=?, email=?, confirmed_at=? WHERE id=?').run(name, phone, login || null, email, confirmedAt, u.id);
    const next = { ...u, name, phone, login: login || null, email, confirmed_at: confirmedAt };
    if (email !== u.email) mailReset(next);
    send(res, 200, { ok: true, user: publicUser(next), mailed: email !== u.email });
  },

  /* смена пароля: нужен текущий; другие входы закрываются, этот остаётся */
  async 'POST /api/password'(req, res) {
    const u = sessionUser(req);
    if (!u) return fail(res, 401, 'Нужно войти');
    if (limited('pw:' + u.id, 10, HOUR)) return fail(res, 429, 'Слишком много попыток. Попробуйте позже.');
    const b = await body(req), pw = String(b.password || '');
    if (!checkPw(String(b.current || ''), u.pass)) return fail(res, 403, 'Текущий пароль не подошёл');
    if (pw.length < 8 || pw.length > 100) return fail(res, 400, 'Новый пароль: от 8 символов');
    db.prepare('UPDATE users SET pass=? WHERE id=?').run(hashPw(pw), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    startSession(res, u.id);
    send(res, 200, { ok: true });
  },

  /* тестовые профили для экрана входа; вне демо-режима их нет */
  async 'GET /api/demo'(req, res) {
    if (!DEMO) return fail(res, 404, 'Не найдено');
    send(res, 200, { ok: true, accounts: DEMO_ACCOUNTS });
  },

  /* ---- мастера и администраторы ---- */
  /* все заявки: открытые сверху; на странице последние 300 */
  async 'GET /api/staff/orders'(req, res) {
    const u = staffUser(req, res); if (!u) return;
    const orders = db.prepare(`SELECT o.id,o.device,o.problem,o.status,o.note,o.client_note,o.eta,o.price,o.cost,o.master_id,o.created_at,o.updated_at,
        COALESCE(NULLIF(m.name,''),m.email) AS master, c.name,c.phone,c.email,c.confirmed_at IS NOT NULL AS confirmed
      FROM orders o JOIN users c ON c.id=o.user_id LEFT JOIN users m ON m.id=o.master_id
      ORDER BY (o.status IN ('done','cancel')), o.id DESC LIMIT 300`).all()
      .map(o => ({ ...o, confirmed: !!o.confirmed, statusText: STATUS[o.status] }));
    const masters = db.prepare("SELECT id,name,email,role FROM users WHERE role IN ('master','staff','reception','admin') ORDER BY role='admin', name").all();
    send(res, 200, { ok: true, user: publicUser(u), statuses: STATUS, orders, masters, demo: DEMO });
  },

  /* отчёты: только администратор. Все выданные заявки с датой последней выдачи; суммы за период считает страница */
  async 'GET /api/staff/report'(req, res) {
    const u = staffUser(req, res); if (!u) return;
    if (u.role !== 'admin') return fail(res, 403, 'Отчёты видит только администратор');
    const rows = db.prepare(`SELECT o.id, o.price, o.cost, COALESCE(NULLIF(m.name,''),m.email) AS master,
        COALESCE((SELECT MAX(e.at) FROM events e WHERE e.order_id=o.id AND e.status='done'), o.updated_at) AS at
      FROM orders o LEFT JOIN users m ON m.id=o.master_id WHERE o.status='done'`).all();
    send(res, 200, { ok: true, rows });
  },

  /* статус, заметка, мастер, срок. Мастер правит свои и свободные заявки; назначать других может админ или приёмщик.
     Приёмщик принимает и выдаёт устройства, отменяет заявки; оценку, «готово» и суммы ставит мастер или админ.
     Клиенту уходит письмо при смене статуса, если почта подтверждена */
  async 'POST /api/staff/order'(req, res) {
    const u = staffUser(req, res); if (!u) return;
    const b = await body(req), admin = u.role === 'admin', rec = u.role === 'reception';
    const o = db.prepare('SELECT o.*, c.email, c.name, c.confirmed_at FROM orders o JOIN users c ON c.id=o.user_id WHERE o.id=?').get(+b.id || 0);
    if (!o) return fail(res, 404, 'Заявка не найдена');
    if (!admin && !rec && o.master_id && o.master_id !== u.id) return fail(res, 403, 'Заявка закреплена за другим мастером');
    if (b.status !== undefined && !STATUS[b.status]) return fail(res, 400, 'Неизвестный статус');
    const status = b.status ?? o.status, note = b.note === undefined ? o.note : clip(b.note, 500);
    if (rec && status !== o.status && (status === 'quote' || status === 'ready')) return fail(res, 403, 'Оценку и готовность отмечает мастер');
    let master = o.master_id;
    if (b.master_id !== undefined) {
      master = b.master_id ? +b.master_id : null;
      if (master && !db.prepare("SELECT 1 FROM users WHERE id=? AND role IN ('master','staff','admin')").get(master)) return fail(res, 400, 'Нет такого мастера');
      if (!admin && !rec && master && master !== u.id) return fail(res, 403, 'Назначать других может администратор или приёмщик');
    } else if (!master && !admin && !rec && status !== 'new' && status !== 'cancel') master = u.id;   // взял в работу, значит его заявка
    let eta = o.eta;
    if (b.eta !== undefined) { eta = b.eta ? Number(b.eta) : null; if (eta !== null && !(eta > 0 && eta < 4e12)) return fail(res, 400, 'Проверьте дату'); }
    /* суммы в рублях: целое число или пусто */
    const money = (k, cur) => {
      if (b[k] === undefined) return cur;
      if (b[k] === null || b[k] === '') return null;
      const n = Number(b[k]);
      return Number.isInteger(n) && n >= 0 && n <= 1e7 ? n : NaN;
    };
    const price = money('price', o.price), cost = money('cost', o.cost);
    if (Number.isNaN(price) || Number.isNaN(cost)) return fail(res, 400, 'Сумма: целое число рублей');
    if (rec && (price !== o.price || cost !== o.cost)) return fail(res, 403, 'Суммы ставит мастер');
    const client_note = b.client_note === undefined ? o.client_note : clip(b.client_note, 500);
    if (status !== o.status) {
      if (status === 'quote' && !price) return fail(res, 400, 'Укажите цену для клиента');
      if (status === 'quote' && !eta) return fail(res, 400, 'Укажите срок готовности');
      if (status === 'work' && (o.status === 'new' || o.status === 'quote') && b.received !== true) return fail(res, 400, 'Отметьте, что клиент согласен и устройство у нас');
      if (status === 'ready' && !price) return fail(res, 400, 'Укажите итоговую сумму для клиента');
      if (status === 'done' && b.returned !== true) return fail(res, 400, 'Отметьте, что устройство передано клиенту');
      if (status === 'work' && !eta) eta = now() + 3 * DAY;   // срок по умолчанию, мастер может поменять
    }
    const t = now();
    db.prepare('UPDATE orders SET status=?, note=?, client_note=?, master_id=?, eta=?, price=?, cost=?, updated_at=? WHERE id=?').run(status, note, client_note, master, eta, price, cost, t, o.id);
    if (status !== o.status) db.prepare('INSERT INTO events(order_id,status,at) VALUES(?,?,?)').run(o.id, status, t);
    if (status !== o.status && status !== 'new' && o.confirmed_at)
      sendMail(o.email, `Северный мост: заявка № ${o.id}, ${STATUS[status].toLowerCase()}`,
        `${o.name ? o.name + ', з' : 'З'}аявка № ${o.id} (${o.device}): ${STATUS[status].toLowerCase()}.${(status === 'ready' || status === 'quote') && price ? `\nСтоимость: ${price} ₽.` : ''}${status === 'quote' ? `${eta ? `\nСрок готовности: ${new Date(eta).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Asia/Yekaterinburg' })}.` : ''}\nМастер позвонит вам, чтобы согласовать цену. Устройство несите после звонка.` : ''}${client_note ? `\nКомментарий мастера: ${client_note}` : ''}\n\nСледить за ремонтом: ${BASE}/cabinet`);
    const m = master && db.prepare('SELECT name,email FROM users WHERE id=?').get(master);
    send(res, 200, { ok: true, status, statusText: STATUS[status], note, client_note, eta, price, cost, master_id: master, master: m ? (m.name || m.email) : null, updated_at: t });
  },
};

/* пускает мастеров (master, прежний staff), приёмщиков и администраторов; иначе сам отвечает 401/403 и возвращает null */
function staffUser(req, res) {
  const u = sessionUser(req);
  if (!u) { fail(res, 401, 'Нужно войти'); return null; }
  if (u.role === 'client') { fail(res, 403, 'Нет доступа'); return null; }
  return u;
}

/* node server.js --backup файл: целостная копия базы, можно при работающем сервере */
const bi = process.argv.indexOf('--backup');
if (bi > 0) {
  const out = process.argv[bi + 1];
  if (!out) { console.error('Использование: node server.js --backup файл.db'); process.exit(1); }
  db.prepare('VACUUM INTO ?').run(path.resolve(out)); console.log('Копия базы:', path.resolve(out)); process.exit(0);
}

/* node server.js --staff почта [master|reception|admin] [имя]: завести сотрудника, ему уходит письмо со ссылкой на пароль */
const ai = process.argv.indexOf('--staff');
const cli = ai > 0 || bi > 0;
if (ai > 0) {
  const [email, role = 'master', ...nm] = process.argv.slice(ai + 1);
  if (!EMAIL_RE.test(email || '') || !['master', 'reception', 'admin'].includes(role)) { console.error('Использование: node server.js --staff почта [master|reception|admin] [имя]'); process.exit(1); }
  const u = upsertUser(email.toLowerCase(), nm.join(' '), '');
  db.prepare('UPDATE users SET role=?, confirmed_at=COALESCE(confirmed_at,?) WHERE id=?').run(role, now(), u.id);
  Promise.resolve(mailReset(u)).then(() => { console.log(`Готово: ${u.email}, роль ${role}. Письмо со ссылкой для пароля: см. строки выше (при сбое SMTP оно лежит в outbox).`); process.exit(0); });
}

function seedDemo() {
  const person = (login, email, name, phone, role, pass) => {
    let u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (!u) {
      const r = db.prepare('INSERT INTO users(email,login,name,phone,role,pass,confirmed_at,created_at) VALUES(?,?,?,?,?,?,?,?)').run(email, login, name, phone, role, pass ? hashPw(pass) : null, now(), now());
      return { id: Number(r.lastInsertRowid), fresh: true };
    }
    if (pass) db.prepare('UPDATE users SET pass=? WHERE id=?').run(hashPw(pass), u.id);   // пароль демо-профилей возвращается к 1234 при каждом запуске
    return { id: u.id, fresh: false };
  };
  const cl = person('клиент', 'klient@demo.test', 'Ирина Соколова', '+79122223344', 'client', '1234');
  const m1 = person('мастер', 'master@demo.test', 'Дмитрий Орлов', '+79123334455', 'master', '1234');
  person('админ', 'admin@demo.test', 'Алексей Северов', '+79124445566', 'admin', '1234');
  person('приёмщик', 'priem@demo.test', 'Ольга Белова', '+79126667788', 'reception', '1234');
  if (!cl.fresh) return;
  const m2 = person(null, 'master2@demo.test', 'Руслан Гарипов', '', 'master', null);
  const others = ['Игорь Лебедев', 'Олеся Мартынова', 'Павел Громов', 'Наталья Ким', 'Сергей Дроздов', 'Елена Фомина', 'Артём Беляев']
    .map((n, i) => person(null, `client${i + 1}@demo.test`, n, `+7912555${String(1000 + i * 111).slice(0, 4)}`, 'client', null).id);
  const t0 = now(), at = h => Math.round(t0 - h * HOUR);
  /* ago: во сколько часов назад наступил шаг; eta: через сколько часов обещана готовность */
  const add = (uid, device, problem, steps, master, eta, note = '', x = {}) => {
    const last = steps[steps.length - 1][0], first = at(steps[0][1]);
    const r = db.prepare('INSERT INTO orders(id,user_id,device,problem,status,note,client_note,price,cost,master_id,eta,created_at,updated_at) VALUES((SELECT COALESCE(MAX(id),1000)+1 FROM orders),?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(uid, device, problem, last, note, x.say || '', x.price ?? null, x.cost ?? null, master, eta == null ? null : at(-eta), first, at(steps[steps.length - 1][1]));
    const id = Number(db.prepare('SELECT id FROM orders WHERE rowid=?').get(r.lastInsertRowid).id);
    for (const [st, ago] of steps) db.prepare('INSERT INTO events(order_id,status,at) VALUES(?,?,?)').run(id, st, at(ago));
  };
  add(cl.id, 'iPhone 13', 'Разбит экран, сенсор не отвечает', [['new', 72], ['work', 50], ['ready', 3]], m1.id, null, 'Дисплей заменён, ждёт выдачи', { price: 12500, cost: 7800, say: 'Заменили дисплей, проверили Face ID и камеры. Гарантия 3 месяца.' });
  add(cl.id, 'MacBook Air M1', 'Не включается после залива', [['new', 50], ['work', 26]], m1.id, 48, 'Плата в ультразвуковой ванне, ждём диагностику после сушки', { say: 'Чистим плату после залива, после сушки скажем, что с ней.' });
  add(cl.id, 'Samsung Galaxy S21', 'Быстро разряжается', [['new', 0.4]], null, null);
  add(cl.id, 'PlayStation 5', 'Шумит и сильно греется', [['new', 290], ['work', 280], ['ready', 218], ['done', 192]], m2.id, null, '', { price: 6500, cost: 1200, say: 'Почистили, заменили термопасту.' });
  add(others[0], 'Lenovo ThinkPad T14', 'Замена SSD и чистка от пыли', [['new', 80], ['work', 60]], m1.id, -26, 'Ждём SSD от поставщика, задержка', { price: 8900, cost: 5400 });
  add(others[1], 'iPad Air', 'Не заряжается', [['new', 28], ['work', 22], ['ready', 2]], m2.id, null, '', { price: 5400, cost: 2900, say: 'Заменили разъём зарядки.' });
  add(others[2], 'Xiaomi Redmi Note 12', 'Не видит SIM-карту', [['new', 40]], null, null);
  add(others[3], 'ASUS ROG Strix', 'Перегрев, выключается в играх', [['new', 40], ['work', 16]], m2.id, 6, 'Нужна термопаста и новая подушка вентилятора', { price: 4200, cost: 1800 });
  add(others[4], 'Apple Watch 7', 'Замена аккумулятора', [['new', 140], ['work', 120], ['ready', 100], ['done', 90]], m1.id, null, '', { price: 4900, cost: 2600 });
  add(others[5], 'HP LaserJet', 'Не захватывает бумагу', [['new', 100], ['cancel', 80]], null, null, 'Клиент отказался: дешевле купить новый');
  add(others[6], 'iPhone 12', 'Не работает Face ID', [['new', 2.5]], null, null);
  add(others[2], 'Honor 90', 'Не работает динамик', [['new', 20], ['work', 15]], m1.id, 30, '', { price: 3200 });
}
if (DEMO && !process.argv.includes('--backup') && !process.argv.includes('--staff')) { seedDemo(); console.log('ДЕМО-РЕЖИМ: профили клиент, мастер, админ, пароль 1234. Не для боевого сервера.'); }

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2', '.md': 'text/plain; charset=utf-8' };
function serveFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Не найдено'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  const url = new URL(req.url, BASE);
  const ip = (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()) || req.socket.remoteAddress || '';
  try {
    const h = api[`${req.method} ${url.pathname}`];
    if (h) return await h(req, res, ip);
    if (url.pathname.startsWith('/api/')) return fail(res, 404, 'Не найдено');
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Не поддерживается');
    if (url.pathname === '/pages.css') return serveFile(res, path.join(PAGES, '_base.css'));
    if (url.pathname === '/cabinet') return serveFile(res, path.join(PAGES, 'cabinet.html'));
    if (url.pathname === '/staff') { res.writeHead(302, { Location: '/cabinet' }); return res.end(); }   // раньше был отдельный кабинет сотрудников
    if (url.pathname === '/logo.svg') return serveFile(res, path.join(PAGES, 'logo.svg'));
    if (url.pathname === '/set-password') return serveFile(res, path.join(PAGES, 'set-password.html'));
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { return fail(res, 400, 'Плохой адрес'); }
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(SITE, p);
    if (!file.startsWith(SITE + path.sep) || p.split('/').some(s => s.startsWith('.'))) return fail(res, 404, 'Не найдено');
    serveFile(res, file);
  } catch (e) {
    if (e.code === 400 || e.code === 413 || e.code === 415) return fail(res, e.code, 'Неверный запрос');
    console.error(e); fail(res, 500, 'Ошибка сервера. Попробуйте ещё раз.');
  }
});
/* Один раз напоминаем тем, кто оставил заявку, но не подтвердил почту за REMIND_MIN минут (по умолчанию 60).
   Опечатку в адресе письмо не лечит: для этого сотрудник видит пометку в /staff и звонит. */
const REMIND_AFTER = (process.env.REMIND_MIN === undefined ? 60 : +process.env.REMIND_MIN) * MIN;
function remindUnconfirmed() {
  const users = db.prepare(`SELECT * FROM users WHERE role='client' AND confirmed_at IS NULL AND pass IS NULL AND reminded_at IS NULL
    AND created_at<? AND EXISTS(SELECT 1 FROM orders WHERE user_id=users.id)`).all(now() - REMIND_AFTER);
  for (const u of users) {
    db.prepare('UPDATE users SET reminded_at=? WHERE id=?').run(now(), u.id);   // сначала отметка, чтобы при сбое не слать в цикле
    mailConfirm(u, true);
  }
}
if (!cli) {
  setTimeout(remindUnconfirmed, 10e3).unref();
  setInterval(remindUnconfirmed, 5 * MIN).unref();
}
if (!cli) server.listen(PORT, '127.0.0.1', () => console.log(`Северный мост: ${BASE}  (кабинет: ${BASE}/cabinet)`));
