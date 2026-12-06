require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const multer = require('multer');
const multerS3 = require('multer-s3');
const { S3Client, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const Database = require('better-sqlite3');

const { BOT_TOKEN = '', PORT = 3000, ALLOW_DEV } = process.env;
const ADMINS = (process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
let DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
try { fs.mkdirSync(DATA, { recursive: true }); fs.accessSync(DATA, fs.constants.W_OK); }
catch (e) {
  DATA = path.join(os.tmpdir(), 'market-data'); fs.mkdirSync(DATA, { recursive: true });
  console.warn('DATA_DIR недоступна для записи. База во временной папке ' + DATA + ' и пропадёт при перезапуске!');
}
// Фото: если заданы S3_* переменные — хранятся в S3, иначе в папке на диске
const E = process.env;
const S3 = !!(E.S3_ENDPOINT && E.S3_BUCKET && E.S3_ACCESS_KEY && E.S3_SECRET_KEY);
const UPLOADS = path.join(DATA, 'uploads');
if (!S3) fs.mkdirSync(UPLOADS, { recursive: true });
const s3 = S3 ? new S3Client({ region: E.S3_REGION || 'ru-1', endpoint: E.S3_ENDPOINT, forcePathStyle: true,
  credentials: { accessKeyId: E.S3_ACCESS_KEY, secretAccessKey: E.S3_SECRET_KEY } }) : null;
const PUBLIC_URL = (E.S3_PUBLIC_URL || (S3 ? `${E.S3_ENDPOINT.replace(/\/$/, '')}/${E.S3_BUCKET}` : '')).replace(/\/$/, '');

// ---------- БД ----------
const db = new Database(path.join(DATA, 'market.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, first_name TEXT, username TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, icon TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS listings (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, category_id INTEGER NOT NULL,
  title TEXT NOT NULL, description TEXT DEFAULT '', price INTEGER DEFAULT 0, city TEXT DEFAULT 'Сыктывкар',
  status TEXT DEFAULT 'pending', views INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS images (id INTEGER PRIMARY KEY AUTOINCREMENT, listing_id INTEGER NOT NULL, filename TEXT NOT NULL, sort_order INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS chats (id INTEGER PRIMARY KEY AUTOINCREMENT, buyer_id TEXT NOT NULL, seller_id TEXT NOT NULL, listing_id INTEGER NOT NULL,
  UNIQUE(buyer_id, seller_id, listing_id));
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, sender_id TEXT NOT NULL, text TEXT NOT NULL,
  is_read INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS favorites (user_id TEXT NOT NULL, listing_id INTEGER NOT NULL, PRIMARY KEY(user_id, listing_id));
CREATE INDEX IF NOT EXISTS i_l ON listings(status, category_id, created_at DESC);
CREATE INDEX IF NOT EXISTS i_m ON messages(chat_id, id);
`);
const CATS = [['Недвижимость','🏠'],['Транспорт','🚗'],['Работа','💼'],['Услуги','🛠️'],['Личные вещи','👕'],
  ['Для дома','🪑'],['Электроника','📱'],['Хобби','🎸'],['Животные','🐾'],['Даром','🎁'],['Цифровой товар','💾']];
const hasCat = db.prepare('SELECT 1 FROM categories WHERE name = ?');
const addCat = db.prepare('INSERT INTO categories (name, icon) VALUES (?, ?)');
CATS.forEach(([n, i]) => { if (!hasCat.get(n)) addCat.run(n, i); });

// ---------- Проверка пользователя MAX (по документации dev.max.ru/docs/webapps/validation) ----------
function verifyInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  const pairs = initData.split('&').map(p => { const i = p.indexOf('='); return [p.slice(0, i), decodeURIComponent(p.slice(i + 1))]; });
  const hashes = pairs.filter(p => p[0] === 'hash');
  if (hashes.length !== 1) return null;
  const rest = pairs.filter(p => p[0] !== 'hash').sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const str = rest.map(p => p[0] + '=' + p[1]).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = Buffer.from(crypto.createHmac('sha256', secret).update(str).digest('hex'));
  const got = Buffer.from(hashes[0][1]);
  if (calc.length !== got.length || !crypto.timingSafeEqual(calc, got)) return null;
  const d = Object.fromEntries(rest);
  if (Date.now() / 1000 - Number(d.auth_date) > 86400) return null;
  try { return JSON.parse(d.user); } catch { return null; }
}

// ---------- Уведомления в MAX ----------
async function notify(uid, text) {
  const n = String(uid).replace('max_', '');
  if (!BOT_TOKEN || !/^\d+$/.test(n)) return;
  try {
    const r = await fetch(`https://platform-api.max.ru/messages?user_id=${n}`, {
      method: 'POST',
      headers: { Authorization: BOT_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.slice(0, 500) })
    });
    if (!r.ok) console.error('MAX notify', r.status, await r.text());
  } catch (e) { console.error('MAX notify', e.message); }
}

// ---------- Приложение ----------
const app = express();
app.get('/health', (req, res) => res.status(200).send('ok'));
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));
if (S3) app.get('/uploads/:f', (req, res) => res.redirect(302, `${PUBLIC_URL}/${encodeURIComponent(req.params.f)}`));
else app.use('/uploads', express.static(UPLOADS, { maxAge: '7d' }));

const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
const newName = f => crypto.randomBytes(12).toString('hex') + EXT[f.mimetype];
const storage = S3
  ? multerS3({ s3, bucket: E.S3_BUCKET, contentType: multerS3.AUTO_CONTENT_TYPE, key: (req, f, cb) => cb(null, newName(f)) })
  : multer.diskStorage({ destination: UPLOADS, filename: (req, f, cb) => cb(null, newName(f)) });
const upload = multer({
  storage,
  fileFilter: (req, f, cb) => cb(null, /^image\/(jpeg|png|webp|gif)$/.test(f.mimetype)),
  limits: { fileSize: 5 * 1024 * 1024, files: 5 }
});

const api = express.Router();
app.use('/api', api);

api.use((req, res, next) => {
  let u = verifyInitData(req.get('x-max-init'));
  if (!u && ALLOW_DEV === '1' && req.get('x-dev-user')) u = { id: req.get('x-dev-user'), first_name: 'Dev' };
  if (!u) return res.status(401).json({ error: 'Откройте приложение из MAX' });
  req.uid = 'max_' + u.id;
  req.isAdmin = ADMINS.includes(req.uid);
  db.prepare(`INSERT INTO users (id, first_name, username) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET first_name = excluded.first_name, username = excluded.username`)
    .run(req.uid, u.first_name || 'Пользователь', u.username || null);
  next();
});
const adminOnly = (req, res, next) => (req.isAdmin ? next() : res.status(403).json({ error: 'Нет прав' }));

api.get('/me', (req, res) => res.json({ id: req.uid, isAdmin: req.isAdmin }));
api.get('/categories', (req, res) => res.json(db.prepare('SELECT * FROM categories').all()));

const LIST = `SELECT l.*, (SELECT filename FROM images WHERE listing_id = l.id ORDER BY sort_order LIMIT 1) main_image FROM listings l`;

api.get('/listings', (req, res) => {
  const { search, category } = req.query;
  let q = LIST + ` WHERE l.status = 'active'`; const p = [];
  if (category) { q += ' AND l.category_id = ?'; p.push(Number(category)); }
  if (search) { q += ' AND l.title LIKE ?'; p.push(`%${search}%`); }
  res.json(db.prepare(q + ' ORDER BY l.id DESC LIMIT 60').all(...p));
});
api.get('/listings/mine', (req, res) => res.json(db.prepare(LIST + ' WHERE l.user_id = ? ORDER BY l.id DESC').all(req.uid)));

api.get('/listings/:id', (req, res) => {
  const l = db.prepare('SELECT l.*, u.first_name seller_name FROM listings l LEFT JOIN users u ON u.id = l.user_id WHERE l.id = ?').get(req.params.id);
  const mine = l && l.user_id === req.uid;
  if (!l || (l.status !== 'active' && !mine && !req.isAdmin)) return res.status(404).json({ error: 'Не найдено' });
  if (l.status === 'active' && !mine) db.prepare('UPDATE listings SET views = views + 1 WHERE id = ?').run(l.id);
  l.images = db.prepare('SELECT filename FROM images WHERE listing_id = ? ORDER BY sort_order').all(l.id);
  l.mine = mine;
  l.fav = !!db.prepare('SELECT 1 FROM favorites WHERE user_id = ? AND listing_id = ?').get(req.uid, l.id);
  res.json(l);
});

api.post('/listings', upload.array('images', 5), (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 100);
  const cat = db.prepare('SELECT id FROM categories WHERE id = ?').get(Number(req.body.categoryId));
  if (!title || !cat) return res.status(400).json({ error: 'Укажите название и категорию' });
  const price = Math.max(0, Math.min(1e9, parseInt(req.body.price) || 0));
  const status = req.isAdmin ? 'active' : 'pending';
  const id = db.prepare('INSERT INTO listings (user_id, category_id, title, description, price, status) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.uid, cat.id, title, String(req.body.description || '').slice(0, 2000), price, status).lastInsertRowid;
  const ins = db.prepare('INSERT INTO images (listing_id, filename, sort_order) VALUES (?, ?, ?)');
  (req.files || []).forEach((f, i) => ins.run(id, f.filename || f.key, i));
  if (status === 'pending') ADMINS.forEach(a => notify(a, `Новое объявление на модерации: «${title}»`));
  res.json({ id, status, message: status === 'pending' ? 'Отправлено на модерацию' : 'Опубликовано' });
});

function removeListing(id) {
  db.prepare('SELECT filename FROM images WHERE listing_id = ?').all(id)
    .forEach(i => S3
      ? s3.send(new DeleteObjectCommand({ Bucket: E.S3_BUCKET, Key: i.filename })).catch(e => console.error('S3 delete', e.message))
      : fs.unlink(path.join(UPLOADS, i.filename), () => {}));
  db.prepare('DELETE FROM images WHERE listing_id = ?').run(id);
  db.prepare('DELETE FROM favorites WHERE listing_id = ?').run(id);
  db.prepare('DELETE FROM listings WHERE id = ?').run(id);
}
api.delete('/listings/:id', (req, res) => {
  const l = db.prepare('SELECT user_id FROM listings WHERE id = ?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'Не найдено' });
  if (l.user_id !== req.uid && !req.isAdmin) return res.status(403).json({ error: 'Нет прав' });
  removeListing(req.params.id);
  res.json({ ok: true });
});

// Избранное
api.post('/favorites/:id', (req, res) => {
  const r = db.prepare('DELETE FROM favorites WHERE user_id = ? AND listing_id = ?').run(req.uid, req.params.id);
  if (!r.changes) db.prepare('INSERT OR IGNORE INTO favorites VALUES (?, ?)').run(req.uid, req.params.id);
  res.json({ fav: !r.changes });
});
api.get('/favorites', (req, res) =>
  res.json(db.prepare(LIST + ` JOIN favorites f ON f.listing_id = l.id WHERE f.user_id = ? AND l.status = 'active'`).all(req.uid)));

// Чаты
function myChat(id, uid) {
  const c = db.prepare('SELECT * FROM chats WHERE id = ?').get(id);
  return c && (c.buyer_id === uid || c.seller_id === uid) ? c : null;
}
api.post('/chats', (req, res) => {
  const l = db.prepare("SELECT id, user_id FROM listings WHERE id = ? AND status = 'active'").get(Number(req.body.listingId));
  if (!l) return res.status(404).json({ error: 'Объявление не найдено' });
  if (l.user_id === req.uid) return res.status(400).json({ error: 'Это ваше объявление' });
  db.prepare('INSERT OR IGNORE INTO chats (buyer_id, seller_id, listing_id) VALUES (?, ?, ?)').run(req.uid, l.user_id, l.id);
  res.json({ chatId: db.prepare('SELECT id FROM chats WHERE buyer_id = ? AND seller_id = ? AND listing_id = ?').get(req.uid, l.user_id, l.id).id });
});
api.get('/chats', (req, res) => res.json(db.prepare(`
  SELECT c.id, l.title,
    CASE WHEN c.buyer_id = @u THEN us.first_name ELSE ub.first_name END companion,
    (SELECT text FROM messages WHERE chat_id = c.id ORDER BY id DESC LIMIT 1) last,
    (SELECT COUNT(*) FROM messages WHERE chat_id = c.id AND sender_id != @u AND is_read = 0) unread
  FROM chats c JOIN listings l ON l.id = c.listing_id
  JOIN users us ON us.id = c.seller_id JOIN users ub ON ub.id = c.buyer_id
  WHERE c.buyer_id = @u OR c.seller_id = @u
  ORDER BY (SELECT MAX(id) FROM messages WHERE chat_id = c.id) DESC, c.id DESC`).all({ u: req.uid })));
api.get('/chats/:id/messages', (req, res) => {
  if (!myChat(req.params.id, req.uid)) return res.status(404).json({ error: 'Чат не найден' });
  db.prepare('UPDATE messages SET is_read = 1 WHERE chat_id = ? AND sender_id != ?').run(req.params.id, req.uid);
  res.json({ messages: db.prepare('SELECT id, sender_id, text FROM messages WHERE chat_id = ? ORDER BY id').all(req.params.id) });
});
api.post('/chats/:id/messages', (req, res) => {
  const c = myChat(req.params.id, req.uid);
  const text = String(req.body.text || '').trim().slice(0, 1000);
  if (!c || !text) return res.status(400).json({ error: 'Пустое сообщение' });
  db.prepare('INSERT INTO messages (chat_id, sender_id, text) VALUES (?, ?, ?)').run(c.id, req.uid, text);
  const to = c.buyer_id === req.uid ? c.seller_id : c.buyer_id;
  const l = db.prepare('SELECT title FROM listings WHERE id = ?').get(c.listing_id);
  notify(to, `💬 «${l ? l.title : 'Объявление'}»: ${text}`);
  res.json({ ok: true });
});

// Модерация (только ADMIN_IDS)
api.get('/admin/pending', adminOnly, (req, res) => res.json(db.prepare(LIST + " WHERE l.status = 'pending' ORDER BY l.id").all()));
api.post('/admin/listings/:id/:action(approve|reject)', adminOnly, (req, res) => {
  const l = db.prepare('SELECT user_id, title FROM listings WHERE id = ?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'Не найдено' });
  const ok = req.params.action === 'approve';
  db.prepare('UPDATE listings SET status = ? WHERE id = ?').run(ok ? 'active' : 'rejected', req.params.id);
  const reason = String(req.body.reason || '').slice(0, 200);
  notify(l.user_id, ok ? `✅ «${l.title}» опубликовано` : `❌ «${l.title}» отклонено${reason ? '. Причина: ' + reason : ''}`);
  res.json({ ok: true });
});

api.use((err, req, res, next) => {
  console.error(err);
  res.status(err instanceof multer.MulterError ? 400 : 500).json({ error: err instanceof multer.MulterError ? 'Фото: до 5 штук, до 5 МБ' : 'Ошибка сервера' });
});

app.listen(PORT, '0.0.0.0', () => console.log('Запущено на порту ' + PORT + (BOT_TOKEN ? '' : ' (BOT_TOKEN не задан!)')));
