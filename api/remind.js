// Серверная функция Vercel: напоминания об эфирах.
//
// 1) Каждые 5 минут её вызывает Supabase (pg_cron, см. supabase/reminders.sql) с секретным ключом.
//    Функция спрашивает у базы, какие напоминания пора отправить, и рассылает их:
//    push-уведомления на телефоны участников и, если выбрана группа, сообщение в Telegram.
// 2) Администратор из кабинета «Участники»: создать ключи push ({action:'push-setup'}),
//    найти Telegram-группу ({action:'find'}), отправить проверку в группу ({action:'test'}).
//
// Для push ничего настраивать не нужно: ключи создаются сами и хранятся в Supabase.
// Для Telegram нужна переменная окружения TELEGRAM_BOT_TOKEN в Vercel и бот в группе участников.

const SUPABASE_URL = 'https://txyawjxefzzwxvypfvlr.supabase.co';
const SUPABASE_KEY = 'sb_publishable_TQj7UK_FS5p6nW7T3vRy7g_9x8DWxSV';
const SITE_URL = 'https://khavro-tracker.vercel.app';
const MODULES = [
  'Самосаботаж и скрытые выгоды', 'Разрушение старых программ', 'Сепарация и взросление', 'Дефициты и самооценка',
  'Самоценность и проявленность', 'Убеждения и растяжка', 'Выход из сценариев', 'Новая идентичность'
];

function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function safeLink(u) { return /^https?:\/\//i.test(String(u || '')) ? String(u) : ''; }

async function rpc(name, args, token) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/rpc/' + name, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + (token || SUPABASE_KEY), 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {})
  });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { ok: r.ok, status: r.status, json };
}

async function tg(token, method, body) {
  const r = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {})
  });
  return r.json().catch(() => ({}));
}

function dayLabel(iso) {
  return new Date(iso).toLocaleDateString('ru-RU', { timeZone: 'Europe/Kyiv', weekday: 'long', day: 'numeric', month: 'long' });
}

function pushPayload(it) {
  const live = safeLink(it.live_url);
  const soon = it.kind === 'day' ? 'Завтра' : it.kind === 'half' ? 'Через 30 минут' : 'Через час';
  const title = it.type === 'lesson' ? soon + ' урок с Татьяной' : soon + ' занятие с куратором';
  const m = it.type === 'lesson' ? MODULES[(it.week || 1) - 1] : '';
  const body = (it.kind === 'day' ? dayLabel(it.starts_at) + ', ' : 'Сегодня, ') + it.time + ' по Киеву' +
    (it.type === 'lesson' ? ' · Модуль ' + it.week + (m ? '. ' + m : '') : (it.title ? ' · ' + it.title : '')) +
    (live ? '\nНажмите, чтобы открыть эфир' : '\nСсылка на эфир будет в трекере');
  return JSON.stringify({ title, body, url: live || SITE_URL, tag: (it.type || '') + '-' + (it.week || it.title || '') + '-' + it.kind });
}

async function sendPushes(info, items, cronKey) {
  const subs = info.subs || [];
  if (!subs.length || !info.vapid_public || !info.vapid_private) return { pushed: 0 };
  const webpush = require('web-push');
  webpush.setVapidDetails(SITE_URL, info.vapid_public, info.vapid_private);
  const dead = new Set(); let ok = 0, fail = 0;
  for (const it of items) {
    const payload = pushPayload(it);
    await Promise.all(subs.map(async (sub) => {
      if (dead.has(sub.endpoint)) return;
      try { await webpush.sendNotification(sub, payload, { TTL: 3600 }); ok++; }
      catch (e) { fail++; if (e && (e.statusCode === 404 || e.statusCode === 410)) dead.add(sub.endpoint); }
    }));
  }
  if (dead.size) await rpc('drop_push_subs', { k: cronKey, endpoints: Array.from(dead) });
  return { pushed: ok, failed: fail, dropped: dead.size };
}

const PLAN_NAMES = { rec: 'Записи', flow: 'Поток', deep: 'Глубина', vip: 'VIP' };
// Новые участники — push только тому администратору, кто включил «Присылать мне»
async function sendSignups(info, cronKey) {
  const list = info.signups || [], subs = info.signup_subs || [];
  if (!list.length || !subs.length || !info.vapid_public || !info.vapid_private) return { sent: 0 };
  const webpush = require('web-push');
  webpush.setVapidDetails(SITE_URL, info.vapid_public, info.vapid_private);
  const dead = new Set(); let ok = 0;
  for (const u of list) {
    const who = [u.name || u.email || 'Без имени', PLAN_NAMES[u.plan] || ''].filter(Boolean).join(' · ');
    const payload = JSON.stringify({ title: 'Новый участник в трекере', body: who, url: SITE_URL, tag: 'signup-' + (u.email || u.name) });
    await Promise.all(subs.map(async (sub) => {
      if (dead.has(sub.endpoint)) return;
      try { await webpush.sendNotification(sub, payload, { TTL: 86400 }); ok++; }
      catch (e) { if (e && (e.statusCode === 404 || e.statusCode === 410)) dead.add(sub.endpoint); }
    }));
  }
  if (dead.size) await rpc('drop_push_subs', { k: cronKey, endpoints: Array.from(dead) });
  return { sent: ok };
}

function message(it) {
  const live = safeLink(it.live_url);
  const when = it.kind === 'day' ? 'Завтра, ' + dayLabel(it.starts_at) + ', в ' + esc(it.time) + ' по Киеву' : (it.kind === 'half' ? 'Через 30 минут' : 'Через час') + ', в ' + esc(it.time) + ' по Киеву';
  const lines = [];
  if (it.type === 'lesson') {
    lines.push((it.kind === 'day' ? '🔔' : '⏰') + ' <b>' + when + ' — урок с Татьяной</b>');
    const m = MODULES[(it.week || 1) - 1];
    lines.push('Модуль ' + esc(it.week) + (m ? ' · ' + esc(m) : ''));
  } else {
    lines.push((it.kind === 'day' ? '📅' : '⏰') + ' <b>' + when + ' — занятие с куратором</b>');
    if (it.title) lines.push(esc(it.title));
  }
  lines.push('');
  lines.push(live ? '👉 Ссылка на эфир: ' + esc(live) : 'Ссылка на эфир появится в трекере: ' + SITE_URL);
  return lines.join('\n');
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Только POST' });
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }

  // Вызов по расписанию из Supabase
  const cronKey = req.headers['x-cron-key'];
  if (cronKey) {
    const due = await rpc('due_reminders', { k: String(cronKey) });
    if (!due.ok) return res.status(403).json({ error: 'forbidden' });
    const info = due.json || {}, chat = info.chat, items = info.items || [];
    const signed = await sendSignups(info, String(cronKey)).catch((e) => ({ error: String(e && e.message || e) }));
    if (!items.length) { console.log('cron: nothing due', JSON.stringify({ signups: signed })); return res.status(200).json({ sent: 0, signups: signed }); }
    const push = await sendPushes(info, items, String(cronKey)).catch((e) => ({ error: String(e && e.message || e) }));
    const out = [];
    if (chat && botToken) {
      for (const it of items) {
        const j = await tg(botToken, 'sendMessage', { chat_id: chat, text: message(it), parse_mode: 'HTML', disable_web_page_preview: true });
        out.push({ ok: !!j.ok, error: j.description });
      }
    }
    console.log('cron: sent', JSON.stringify({ items: items.map((it) => it.type + '-' + (it.week || '') + '-' + it.kind + '@' + it.starts_at), push, telegram: out.length }));
    return res.status(200).json({ push, telegram: out });
  }

  // Действия администратора из кабинета
  const userToken = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!userToken) return res.status(401).json({ error: 'Нужен вход' });
  const isAdmin = await rpc('is_admin', {}, userToken);
  if (!isAdmin.ok || isAdmin.json !== true) return res.status(403).json({ error: 'Только для администратора' });

  if (body.action === 'push-setup') {
    const cur = await rpc('push_public_key', {}, userToken);
    if (cur.ok && cur.json) return res.status(200).json({ ok: true, created: false });
    const keys = require('web-push').generateVAPIDKeys();
    const set = await rpc('set_push_keys', { pub: keys.publicKey, priv: keys.privateKey }, userToken);
    return res.status(set.ok ? 200 : 500).json({ ok: set.ok, created: set.ok });
  }

  if (body.action === 'push-test') {
    const b = await rpc('push_test_bundle', {}, userToken);
    if (!b.ok || !b.json) return res.status(409).json({ error: 'Выполните обновлённый reminders.sql в Supabase' });
    const subs = b.json.subs || [];
    if (!b.json.vapid_private) return res.status(409).json({ error: 'Ключи уведомлений ещё не созданы' });
    if (!subs.length) return res.status(409).json({ error: 'Сначала включите напоминания на своём телефоне (вкладка «Старт»)' });
    const webpush = require('web-push');
    webpush.setVapidDetails(SITE_URL, b.json.vapid_public, b.json.vapid_private);
    const payload = JSON.stringify({ title: 'Тестовое напоминание', body: 'Так будут выглядеть напоминания об эфирах. Нажмите, чтобы открыть трекер.', url: SITE_URL, tag: 'test' });
    let ok = 0; const errors = [];
    await Promise.all(subs.map((sub) => webpush.sendNotification(sub, payload, { TTL: 600 }).then(() => { ok++; }, (e) => { errors.push(e && e.statusCode); })));
    return res.status(ok ? 200 : 502).json({ ok, total: subs.length, errors });
  }

  // Оповещение всем участникам: push на все подписанные устройства (+ Telegram-группа, если выбрана)
  if (body.action === 'broadcast') {
    const title = String(body.title || '').trim().slice(0, 60), text = String(body.body || '').trim().slice(0, 200);
    if (!title || !text) return res.status(400).json({ error: 'Нужны заголовок и текст' });
    const b = await rpc('push_all_bundle', {}, userToken);
    if (!b.ok || !b.json) return res.status(409).json({ error: 'Выполните обновлённый reminders.sql в Supabase' });
    if (!b.json.vapid_private) return res.status(409).json({ error: 'Ключи уведомлений ещё не созданы' });
    const subs = b.json.subs || [];
    const webpush = require('web-push');
    webpush.setVapidDetails(SITE_URL, b.json.vapid_public, b.json.vapid_private);
    const payload = JSON.stringify({ title, body: text, url: SITE_URL, tag: 'news-' + Date.now() });
    let ok = 0, fail = 0;
    await Promise.all(subs.map((sub) => webpush.sendNotification(sub, payload, { TTL: 86400 }).then(() => { ok++; }, () => { fail++; })));
    let telegram = false;
    if (botToken && b.json.chat_id) {
      const j = await tg(botToken, 'sendMessage', { chat_id: b.json.chat_id, text: '<b>' + esc(title) + '</b>\n' + esc(text) + '\n' + SITE_URL, parse_mode: 'HTML', disable_web_page_preview: true });
      telegram = !!j.ok;
    }
    return res.status(200).json({ ok, failed: fail, total: subs.length, telegram });
  }

  if (!botToken) return res.status(503).json({ error: 'telegram_not_configured' });

  if (body.action === 'find') {
    // Группы, куда недавно добавили бота или где ему писали (Telegram хранит это сутки)
    const j = await tg(botToken, 'getUpdates', { allowed_updates: ['message', 'my_chat_member', 'chat_member'] });
    const chats = {};
    (j.result || []).forEach((u) => {
      const c = (u.message && u.message.chat) || (u.my_chat_member && u.my_chat_member.chat) || (u.chat_member && u.chat_member.chat);
      if (c && (c.type === 'group' || c.type === 'supergroup')) chats[c.id] = { id: String(c.id), title: c.title || 'Группа' };
    });
    return res.status(200).json({ ok: !!j.ok, error: j.description, chats: Object.values(chats) });
  }

  if (body.action === 'test') {
    const st = await rpc('reminder_status', {}, userToken);
    const chat = st.ok && st.json && st.json.chat_id;
    if (!chat) return res.status(409).json({ error: 'Группа не выбрана' });
    const j = await tg(botToken, 'sendMessage', {
      chat_id: chat, parse_mode: 'HTML', disable_web_page_preview: true,
      text: '✅ <b>Трекер 8 недель</b>\nНапоминания об эфирах будут приходить сюда: за сутки и за час до начала.'
    });
    return res.status(j.ok ? 200 : 502).json({ ok: !!j.ok, error: j.description });
  }

  return res.status(400).json({ error: 'Неизвестное действие' });
};
