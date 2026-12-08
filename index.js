import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { aiReply } from './ai.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = path.join(ROOT, 'config.json');
const AUTH_DIR = path.join(ROOT, 'auth');
const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
let starting = false;
let cachedVersion;
let reconnectTimer;
const chatHistory = new Map();

function saveConfig() {
  const temp = CONFIG + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(cfg, null, 2) + '\n');
  fs.renameSync(temp, CONFIG);
}

function extractText(msg) {
  return msg.message?.conversation
    || msg.message?.extendedTextMessage?.text
    || msg.message?.imageMessage?.caption
    || msg.message?.videoMessage?.caption
    || msg.message?.buttonsResponseMessage?.selectedButtonId
    || msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId
    || '';
}

function bareJid(value) {
  return String(value || '')
    .replace(/^whatsapp:/, '')
    .split(':')[0]
    .split('@')[0]
    .replace(/\D/g, '');
}

function senderIds(msg) {
  const ids = new Set();
  const values = [msg.key.remoteJid, msg.key.remoteJidAlt, msg.key.participant, msg.key.participantAlt];
  for (const value of values) {
    if (!value) continue;
    const full = String(value).toLowerCase();
    ids.add(full);
    const bare = bareJid(value);
    if (bare) ids.add(bare);
  }
  return ids;
}

function isOwner(msg) {
  if (msg.key.fromMe) return true;
  const senders = senderIds(msg);
  return (cfg.owners || []).some(owner => {
    const raw = String(owner || '').toLowerCase().trim();
    if (!raw) return false;
    if (senders.has(raw)) return true;
    const bare = bareJid(raw);
    return bare ? senders.has(bare) : false;
  });
}

function ownIds(sock) {
  const ids = new Set();
  const values = [sock.user?.id, sock.user?.lid, sock.user?.jid];
  for (const value of values) {
    if (!value) continue;
    ids.add(String(value).toLowerCase());
    const bare = bareJid(value);
    if (bare) ids.add(bare);
  }
  return ids;
}

function isSelfChat(sock, jid) {
  const ids = ownIds(sock);
  const raw = String(jid || '').toLowerCase();
  if (ids.has(raw)) return true;
  const bare = bareJid(jid);
  return bare ? ids.has(bare) : false;
}

function parseCommand(text) {
  const prefix = cfg.prefix || '!';
  const body = String(text || '').trim();
  if (!body.startsWith(prefix)) return null;
  const parts = body.slice(prefix.length).trim().split(/\s+/);
  if (!parts[0]) return null;
  return { name: parts[0].toLowerCase(), args: parts.slice(1).join(' ').trim() };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function keywordHit(text, keyword) {
  const key = String(keyword || '').trim().toLowerCase();
  if (!key) return false;
  if (/^[a-z0-9]+$/.test(key)) {
    return new RegExp('(^|[^a-z0-9])' + escapeRegex(key) + '([^a-z0-9]|$)', 'i').test(text);
  }
  return text.includes(key);
}

function match(text) {
  const t = (text || '').trim().toLowerCase();
  for (const rule of cfg.rules || []) {
    if ((rule.keywords || []).some(keyword => keywordHit(t, keyword))) return rule.reply;
  }
  return cfg.defaultReply || '';
}

async function handleCommand(sock, msg, jid, cmd) {
  const reply = text => sock.sendMessage(jid, { text }, { quoted: msg });
  if (cmd.name === 'help' || cmd.name === 'commands') {
    return reply([
      'Commands:',
      '!help',
      '!ping',
      '!status',
      '!reply on|off',
      '!add keyword=reply',
      '!add keyword1,keyword2=reply',
      '!list',
      '!delete keyword|index',
      '!ai',
      'Owner only. Command prefix: ' + (cfg.prefix || '!')
    ].join('\n'));
  }
  if (cmd.name === 'ping') return reply('pong');
  if (cmd.name === 'status') {
    return reply([
      'auto-reply: ' + (cfg.enabled === false ? 'off' : 'on'),
      'ai: ' + (cfg.aiEnabled ? 'on' : 'off'),
      'groups: ' + (cfg.replyGroups ? 'on' : 'off'),
      'rules: ' + (cfg.rules || []).length,
      'owners: ' + (cfg.owners || []).length
    ].join('\n'));
  }
  if (cmd.name === 'ai') {
    const value = cmd.args.toLowerCase();
    if (value === 'on' || value === 'off') cfg.aiEnabled = value === 'on';
    else cfg.aiEnabled = !cfg.aiEnabled;
    saveConfig();
    return reply('AI ' + (cfg.aiEnabled ? 'on' : 'off'));
  }
  if (cmd.name === 'reply') {
    const value = cmd.args.toLowerCase();
    if (value !== 'on' && value !== 'off') return reply('usage: !reply on|off');
    cfg.enabled = value === 'on';
    saveConfig();
    return reply('auto-reply ' + value);
  }
  if (cmd.name === 'add') {
    const pos = cmd.args.indexOf('=');
    if (pos < 1) return reply('usage: !add keyword=reply');
    const keywords = cmd.args.slice(0, pos).split(',').map(k => k.trim()).filter(Boolean);
    const text = cmd.args.slice(pos + 1).trim();
    if (!keywords.length || !text) return reply('usage: !add keyword=reply');
    cfg.rules = cfg.rules || [];
    cfg.rules.push({ keywords, reply: text });
    saveConfig();
    return reply('added ' + keywords.join(', '));
  }
  if (cmd.name === 'list') {
    const rules = cfg.rules || [];
    if (!rules.length) return reply('no rules');
    const lines = rules.map((rule, index) => (index + 1) + '. ' + (rule.keywords || []).join(', ') + ' => ' + rule.reply);
    return reply(lines.join('\n').slice(0, 4000));
  }
  if (cmd.name === 'delete' || cmd.name === 'del') {
    const query = cmd.args.trim();
    if (!query) return reply('usage: !delete keyword|index');
    const rules = cfg.rules || [];
    let index = -1;
    if (/^\d+$/.test(query)) index = Number(query) - 1;
    else index = rules.findIndex(rule => (rule.keywords || []).some(keyword => keyword.toLowerCase() === query.toLowerCase()));
    if (index < 0 || index >= rules.length) return reply('not found');
    const removed = rules.splice(index, 1)[0];
    saveConfig();
    return reply('deleted ' + (removed.keywords || []).join(', '));
  }
  return reply('unknown command. Use !help');
}

async function start() {
  if (starting) return;
  starting = true;
  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    cachedVersion = cachedVersion || (await fetchLatestBaileysVersion()).version;
    const sock = makeWASocket({
      version: cachedVersion,
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: ['Termux', 'Chrome', '1.0.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (u) => {
      const { connection, lastDisconnect, qr } = u;
      if (qr) {
        console.log('Scan QR from WhatsApp > Linked Devices:');
        qrcode.generate(qr, { small: true });
      }
      if (connection === 'open') {
        starting = false;
        console.log('WhatsApp connected');
      }
      if (connection === 'close') {
        starting = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code !== DisconnectReason.loggedOut) {
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => start().catch(console.error), 2000);
        } else {
          console.log('Logged out. Delete auth/ and restart.');
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        try {
          if (!msg.message) continue;
          const jid = msg.key.remoteJid || msg.key.remoteJidAlt || '';
          if (jid === 'status@broadcast') continue;
          if (jid.endsWith('@broadcast')) continue;
          if (jid.endsWith('@newsletter')) continue;
          const text = extractText(msg);
          console.log('incoming', jid, 'fromMe=' + !!msg.key.fromMe, 'text=' + JSON.stringify(text).slice(0, 120));
          const cmd = parseCommand(text);
          if (cmd) {
            if (!isOwner(msg)) {
              console.log('command_denied', jid);
              continue;
            }
            if (!isSelfChat(sock, jid)) {
              console.log('command_ignored_non_self', jid);
              continue;
            }
            await handleCommand(sock, msg, jid, cmd);
            console.log('command', cmd.name, jid);
            continue;
          }
          if (msg.key.fromMe) continue;
          if (cfg.enabled === false) continue;
          if (jid.endsWith('@g.us') && !cfg.replyGroups) continue;
          let reply = '';
          let nextHistory;
          if (cfg.aiEnabled) {
            if (!text) continue;
            const history = chatHistory.get(jid) || [];
            const greeting = !chatHistory.has(jid);
            try {
              reply = await aiReply(text, { history, greeting });
              nextHistory = [...history, { role: 'user', content: text }, { role: 'assistant', content: reply }].slice(-8);
            } catch (e) {
              console.error('ai_error', e?.message || e);
              reply = match(text);
            }
          } else {
            reply = match(text);
          }
          if (!reply) continue;
          await sock.sendMessage(jid, { text: reply }, { quoted: msg });
          if (nextHistory) chatHistory.set(jid, nextHistory);
          console.log('replied', jid);
        } catch (e) {
          console.error('msg_error', e?.message || e);
        }
      }
    });
  } catch (e) {
    starting = false;
    console.error('start_error', e?.message || e);
  }
}

process.on('unhandledRejection', (e) => console.error('unhandledRejection', e?.message || e));
process.on('SIGINT', () => {
  console.log('Stopping...');
  process.exit(0);
});

start().catch(console.error);
