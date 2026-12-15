// Local SQLite store for chats, contacts and messages.
// Everything stays on this machine, in the data directory (default ~/.whatsapp-mcp).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getContentType, normalizeMessageContent } from 'baileys';

export function dataDir() {
  const dir = process.env.WHATSAPP_MCP_DIR || path.join(os.homedir(), '.whatsapp-mcp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const isLid = (jid) => jid.endsWith('@lid');
const isPn = (jid) => jid.endsWith('@s.whatsapp.net');
export const isGroup = (jid) => jid.endsWith('@g.us');

/** Strip the device suffix: "614...:12@s.whatsapp.net" -> "614...@s.whatsapp.net". */
function bare(jid) {
  if (!jid) return '';
  const at = jid.indexOf('@');
  if (at < 0) return jid;
  const server = jid.slice(at + 1) === 'c.us' ? 's.whatsapp.net' : jid.slice(at + 1);
  return `${jid.slice(0, at).split(':')[0]}@${server}`;
}

const MEDIA_LABELS = {
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
  stickerMessage: 'sticker',
  contactMessage: 'contact card',
  contactsArrayMessage: 'contact cards',
  locationMessage: 'location',
  liveLocationMessage: 'live location',
  pollCreationMessage: 'poll',
  pollCreationMessageV2: 'poll',
  pollCreationMessageV3: 'poll',
};

/** Turn a WhatsApp message payload into { type, text }, or null if it is not user-visible. */
export function describeContent(message) {
  const content = normalizeMessageContent(message);
  const type = getContentType(content);
  if (!type) return null;
  const body = content[type];
  if (type === 'conversation') return { type: 'text', text: body };
  if (type === 'extendedTextMessage') return { type: 'text', text: body?.text ?? '' };
  const label = MEDIA_LABELS[type];
  if (!label) return null; // reactions, protocol messages, key distribution, etc.
  let detail = body?.caption || '';
  if (type === 'documentMessage') detail = [body?.fileName, body?.caption].filter(Boolean).join(' - ');
  if (type === 'contactMessage') detail = body?.displayName || '';
  if (label === 'poll') detail = [body?.name, ...(body?.options ?? []).map((o) => `- ${o.optionName}`)].join('\n');
  if (type === 'locationMessage') detail = [body?.name, body?.address].filter(Boolean).join(', ');
  return { type: label, text: detail ? `[${label}] ${detail}` : `[${label}]` };
}

export class Store {
  constructor(dir = dataDir()) {
    this.db = new DatabaseSync(path.join(dir, 'messages.db'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS contacts (
        jid TEXT PRIMARY KEY, name TEXT, notify TEXT, verified_name TEXT
      );
      CREATE TABLE IF NOT EXISTS chats (
        jid TEXT PRIMARY KEY, name TEXT, last_ts INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS messages (
        chat_jid TEXT NOT NULL, id TEXT NOT NULL, from_me INTEGER NOT NULL,
        sender_jid TEXT, ts INTEGER NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL,
        PRIMARY KEY (chat_jid, id)
      );
      CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages (chat_jid, ts);
      CREATE INDEX IF NOT EXISTS messages_ts ON messages (ts);
      CREATE TABLE IF NOT EXISTS lid_map (lid TEXT PRIMARY KEY, pn TEXT NOT NULL);
    `);
    this.reload();
  }

  /** Re-read the id map, which another instance may have added to. */
  reload() {
    this.lidMap = new Map(this.db.prepare('SELECT lid, pn FROM lid_map').all().map((r) => [r.lid, r.pn]));
  }

  close() {
    this.db.close();
  }

  /** Run several writes as one transaction (history sync delivers thousands of rows at once). */
  batch(fn) {
    this.db.exec('BEGIN');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Canonical chat/contact id: device suffix removed, and the phone-number id when a LID is known. */
  canon(jid) {
    const b = bare(jid);
    return this.lidMap.get(b) ?? b;
  }

  /**
   * WhatsApp addresses people either by phone number (@s.whatsapp.net) or by an opaque
   * "LID" (@lid). When we learn that two ids are the same person, fold the LID rows into
   * the phone-number rows so a chat is never split in two.
   */
  learnMapping(a, b) {
    a = bare(a);
    b = bare(b);
    const lid = isLid(a) ? a : isLid(b) ? b : null;
    const pn = isPn(a) ? a : isPn(b) ? b : null;
    if (!lid || !pn || this.lidMap.get(lid) === pn) return;
    this.lidMap.set(lid, pn);
    const run = (sql, ...args) => this.db.prepare(sql).run(...args);
    run('INSERT OR REPLACE INTO lid_map (lid, pn) VALUES (?, ?)', lid, pn);
    run('UPDATE OR IGNORE messages SET chat_jid = ? WHERE chat_jid = ?', pn, lid);
    run('DELETE FROM messages WHERE chat_jid = ?', lid);
    run('UPDATE messages SET sender_jid = ? WHERE sender_jid = ?', pn, lid);
    const oldChat = this.db.prepare('SELECT * FROM chats WHERE jid = ?').get(lid);
    if (oldChat) {
      this.#writeChat(pn, oldChat.name, oldChat.last_ts, oldChat.unread);
      run('DELETE FROM chats WHERE jid = ?', lid);
    }
    const oldContact = this.db.prepare('SELECT * FROM contacts WHERE jid = ?').get(lid);
    if (oldContact) {
      this.#writeContact(pn, oldContact.name, oldContact.notify, oldContact.verified_name);
      run('DELETE FROM contacts WHERE jid = ?', lid);
    }
  }

  #writeContact(jid, name, notify, verifiedName) {
    this.db
      .prepare(
        `INSERT INTO contacts (jid, name, notify, verified_name) VALUES (?, ?, ?, ?)
         ON CONFLICT (jid) DO UPDATE SET
           name = COALESCE(excluded.name, name),
           notify = COALESCE(excluded.notify, notify),
           verified_name = COALESCE(excluded.verified_name, verified_name)`,
      )
      .run(jid, name || null, notify || null, verifiedName || null);
  }

  #writeChat(jid, name, lastTs, unread) {
    this.db
      .prepare(
        `INSERT INTO chats (jid, name, last_ts, unread) VALUES (?, ?, ?, COALESCE(?, 0))
         ON CONFLICT (jid) DO UPDATE SET
           name = COALESCE(excluded.name, name),
           last_ts = MAX(last_ts, excluded.last_ts),
           unread = COALESCE(?, unread)`,
      )
      .run(jid, name || null, lastTs || 0, unread ?? null, unread ?? null);
  }

  upsertContact(c) {
    if (!c?.id) return;
    if (c.lid) this.learnMapping(c.id, c.lid);
    if (c.phoneNumber) this.learnMapping(c.id, c.phoneNumber);
    const jid = this.canon(c.id);
    if (!isPn(jid) && !isLid(jid)) return;
    this.#writeContact(jid, c.name, c.notify, c.verifiedName);
  }

  upsertChat(c) {
    if (!c?.id) return;
    const jid = this.canon(c.id);
    if (!this.#isConversation(jid)) return;
    const unread = c.unreadCount == null ? null : Math.max(0, Number(c.unreadCount));
    this.#writeChat(jid, c.name ?? c.subject, Number(c.conversationTimestamp ?? 0), unread);
  }

  #isConversation(jid) {
    return isPn(jid) || isLid(jid) || isGroup(jid);
  }

  /** Store one WhatsApp message. Returns true if it was a user-visible message we kept. */
  upsertMessage(m) {
    const key = m?.key;
    if (!key?.remoteJid || !key.id) return false;
    if (key.remoteJidAlt) this.learnMapping(key.remoteJid, key.remoteJidAlt);
    if (key.participant && key.participantAlt) this.learnMapping(key.participant, key.participantAlt);
    const chatJid = this.canon(key.remoteJid);
    if (!this.#isConversation(chatJid)) return false; // skip status updates, channels, broadcasts
    const described = describeContent(m.message);
    if (!described) return false;
    const fromMe = key.fromMe ? 1 : 0;
    const senderRaw = isGroup(chatJid) ? key.participant || m.participant : fromMe ? null : chatJid;
    const senderJid = senderRaw ? this.canon(senderRaw) : null;
    const ts = Number(m.messageTimestamp ?? 0) || Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        `INSERT INTO messages (chat_jid, id, from_me, sender_jid, ts, type, text) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (chat_jid, id) DO UPDATE SET text = excluded.text, type = excluded.type`,
      )
      .run(chatJid, key.id, fromMe, senderJid, ts, described.type, described.text);
    this.#writeChat(chatJid, null, ts, null);
    if (!fromMe && senderJid && m.pushName) this.#writeContact(senderJid, null, m.pushName, null);
    return true;
  }

  // ---- reads -------------------------------------------------------------

  static NAME_SQL = `COALESCE(ct.name, ch.name, ct.notify, ct.verified_name)`;

  displayName(jid) {
    const row = this.db
      .prepare(
        `SELECT ${Store.NAME_SQL} AS name FROM (SELECT ? AS jid) j
         LEFT JOIN contacts ct ON ct.jid = j.jid LEFT JOIN chats ch ON ch.jid = j.jid`,
      )
      .get(jid);
    return row?.name || fallbackName(jid);
  }

  listChats({ query, limit = 20 } = {}) {
    const rows = this.db
      .prepare(
        `SELECT ch.jid, ${Store.NAME_SQL} AS name, ch.last_ts, ch.unread,
                (SELECT text FROM messages m WHERE m.chat_jid = ch.jid ORDER BY ts DESC LIMIT 1) AS last_text,
                (SELECT COUNT(*) FROM messages m WHERE m.chat_jid = ch.jid) AS message_count
         FROM chats ch LEFT JOIN contacts ct ON ct.jid = ch.jid
         WHERE (? IS NULL OR ${Store.NAME_SQL} LIKE ? ESCAPE '\\' OR ch.jid LIKE ? ESCAPE '\\')
         ORDER BY ch.last_ts DESC LIMIT ?`,
      )
      .all(query ?? null, like(query), like(query), limit);
    return rows.map((r) => ({ ...r, name: r.name || fallbackName(r.jid) }));
  }

  /** Messages, newest `limit` matching the filters, returned oldest-first. */
  getMessages({ chatJid, query, after, before, limit = 30 } = {}) {
    const rows = this.db
      .prepare(
        `SELECT m.chat_jid, m.id, m.from_me, m.sender_jid, m.ts, m.type, m.text
         FROM messages m
         WHERE (? IS NULL OR m.chat_jid = ?)
           AND (? IS NULL OR m.text LIKE ? ESCAPE '\\')
           AND (? IS NULL OR m.ts >= ?) AND (? IS NULL OR m.ts < ?)
         ORDER BY m.ts DESC LIMIT ?`,
      )
      .all(chatJid ?? null, chatJid ?? null, query ?? null, like(query), after ?? null, after ?? null, before ?? null, before ?? null, limit);
    return rows.reverse().map((r) => ({
      ...r,
      chat_name: this.displayName(r.chat_jid),
      sender_name: r.from_me ? 'Me' : r.sender_jid ? this.displayName(r.sender_jid) : this.displayName(r.chat_jid),
    }));
  }

  /** People and groups whose name or number matches `query`. */
  findRecipients(query, limit = 10) {
    const rows = this.db
      .prepare(
        `SELECT j.jid, ${Store.NAME_SQL} AS name, COALESCE(ch.last_ts, 0) AS last_ts
         FROM (SELECT jid FROM chats UNION SELECT jid FROM contacts) j
         LEFT JOIN contacts ct ON ct.jid = j.jid LEFT JOIN chats ch ON ch.jid = j.jid
         WHERE ${Store.NAME_SQL} LIKE ? ESCAPE '\\' OR j.jid LIKE ? ESCAPE '\\'
         ORDER BY last_ts DESC LIMIT ?`,
      )
      .all(like(query), like(query), limit);
    return rows.map((r) => ({ ...r, name: r.name || fallbackName(r.jid) }));
  }

  /**
   * Resolve what the user typed (a name, phone number or JID) to exactly one chat.
   * Returns { jid } on success, or { candidates } when the name is unknown or ambiguous.
   */
  resolveChat(input) {
    const text = input.trim();
    if (text.includes('@')) return { jid: this.canon(text) };
    const digits = text.replace(/[\s()+.-]/g, '');
    if (/^\d{7,15}$/.test(digits)) return { jid: `${digits}@s.whatsapp.net`, fromNumber: true };
    const candidates = this.findRecipients(text);
    const exact = candidates.filter((c) => c.name.toLowerCase() === text.toLowerCase());
    if (exact.length === 1) return { jid: exact[0].jid };
    if (candidates.length === 1) return { jid: candidates[0].jid };
    return { candidates };
  }

  stats() {
    return this.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM chats) AS chats, (SELECT COUNT(*) FROM contacts) AS contacts,
                COUNT(*) AS messages, MIN(ts) AS oldest_ts, MAX(ts) AS newest_ts FROM messages`,
      )
      .get();
  }
}

function like(query) {
  return query == null ? null : `%${query.replace(/[\\%_]/g, '\\$&')}%`;
}

function fallbackName(jid) {
  const user = jid.split('@')[0];
  if (isPn(jid)) return `+${user}`;
  return isGroup(jid) ? `Group ${user}` : `Unknown (${user})`;
}
