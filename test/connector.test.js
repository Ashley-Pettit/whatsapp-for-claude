import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { acquireLock } from '../src/lock.js';
import { Store } from '../src/store.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mcp-'));
const ALICE = '61400000001@s.whatsapp.net';
const ALICE_LID = '99887766@lid';
const GROUP = '120363000000000001@g.us';

const msg = (remoteJid, id, ts, text, extra = {}) => ({
  key: { remoteJid, id, fromMe: false, ...extra.key },
  messageTimestamp: ts,
  pushName: extra.pushName,
  message: extra.message ?? { conversation: text },
});

function seed(store) {
  store.upsertContact({ id: ALICE, name: 'Alice Example' });
  store.upsertChat({ id: GROUP, name: 'Family', unreadCount: 2 });
  store.upsertMessage(msg(ALICE, 'a1', 1000, 'Lunch on Friday?'));
  store.upsertMessage(msg(ALICE, 'a2', 1100, 'Sure, 12:30', { key: { fromMe: true } }));
  store.upsertMessage(msg(GROUP, 'g1', 1200, 'Who has the keys?', { key: { participant: '61400000002@s.whatsapp.net' }, pushName: 'Bob' }));
}

test('stores messages and resolves names', () => {
  const store = new Store(tmp());
  seed(store);
  const chats = store.listChats();
  assert.deepEqual(chats.map((c) => c.name), ['Family', 'Alice Example']);
  assert.equal(chats[0].unread, 2);

  const alice = store.getMessages({ chatJid: ALICE });
  assert.deepEqual(alice.map((m) => `${m.sender_name}: ${m.text}`), ['Alice Example: Lunch on Friday?', 'Me: Sure, 12:30']);
  assert.equal(store.getMessages({ chatJid: GROUP })[0].sender_name, 'Bob');
  assert.deepEqual(store.getMessages({ query: 'KEYS' }).map((m) => m.id), ['g1']);
  assert.deepEqual(store.getMessages({ after: 1100 }).map((m) => m.id), ['a2', 'g1']);
});

test('resolves recipients by name, number and id', () => {
  const store = new Store(tmp());
  seed(store);
  store.upsertContact({ id: '61400000003@s.whatsapp.net', name: 'Alice Other' });
  assert.equal(store.resolveChat('alice example').jid, ALICE);
  assert.equal(store.resolveChat('family').jid, GROUP);
  assert.equal(store.resolveChat('+61 400 000 009').jid, '61400000009@s.whatsapp.net');
  assert.equal(store.resolveChat(GROUP).jid, GROUP);
  assert.equal(store.resolveChat('alice').candidates.length, 2);
  assert.equal(store.resolveChat('nobody').candidates.length, 0);
});

test('merges a LID-addressed chat into the phone-number chat', () => {
  const store = new Store(tmp());
  seed(store);
  store.upsertMessage(msg(ALICE_LID, 'a3', 1300, 'See you then'));
  assert.equal(store.listChats().length, 3);
  store.upsertMessage(msg(ALICE_LID, 'a4', 1400, 'Running late', { key: { remoteJidAlt: ALICE } }));
  assert.equal(store.listChats().length, 2);
  assert.deepEqual(store.getMessages({ chatJid: ALICE }).map((m) => m.id), ['a1', 'a2', 'a3', 'a4']);
  assert.equal(store.getMessages({ chatJid: ALICE })[3].sender_name, 'Alice Example');
});

test('keeps captions and media labels, ignores non-visible messages', () => {
  const store = new Store(tmp());
  assert.equal(store.upsertMessage(msg(ALICE, 'm1', 1, '', { message: { imageMessage: { caption: 'the view' } } })), true);
  assert.equal(store.upsertMessage(msg(ALICE, 'm2', 2, '', { message: { ephemeralMessage: { message: { audioMessage: {} } } } })), true);
  assert.equal(store.upsertMessage(msg(ALICE, 'm3', 3, '', { message: { reactionMessage: { text: '👍' } } })), false);
  assert.equal(store.upsertMessage(msg('status@broadcast', 'm4', 4, 'status')), false);
  assert.deepEqual(store.getMessages({ chatJid: ALICE }).map((m) => m.text), ['[image] the view', '[audio]']);
});

test('only one process holds the connection lock', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'connection.lock'), String(process.ppid));
  assert.equal(acquireLock(dir).acquired, false);
  fs.writeFileSync(path.join(dir, 'connection.lock'), '999999999'); // dead pid -> stale
  const lock = acquireLock(dir);
  assert.equal(lock.acquired, true);
  lock.release();
});

test('MCP server serves tools over stdio when unpaired', async () => {
  const dir = tmp();
  const store = new Store(dir);
  seed(store);
  store.close();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/server.js', import.meta.url))],
    env: { ...process.env, WHATSAPP_MCP_DIR: dir },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'whatsapp_find_contact',
      'whatsapp_list_chats',
      'whatsapp_read_messages',
      'whatsapp_search_messages',
      'whatsapp_send_message',
      'whatsapp_status',
    ]);
    const call = async (name, args = {}) => {
      const res = await client.callTool({ name, arguments: args });
      return { text: res.content[0].text, isError: !!res.isError };
    };
    assert.match((await call('whatsapp_status')).text, /not linked[\s\S]*Messages stored: 3/);
    assert.match((await call('whatsapp_list_chats')).text, /Family \(2 unread\) - group/);
    assert.match((await call('whatsapp_read_messages', { chat: 'Alice Example' })).text, /Alice Example: Lunch on Friday\?\n.*Me: Sure, 12:30/);
    assert.match((await call('whatsapp_read_messages')).text, /Family \| Bob: Who has the keys\?/);
    assert.match((await call('whatsapp_search_messages', { query: 'lunch' })).text, /Lunch on Friday/);
    assert.equal((await call('whatsapp_read_messages', { chat: 'Alice', after: 'not a date' })).isError, true);
    const send = await call('whatsapp_send_message', { to: 'Alice Example', message: 'hi' });
    assert.equal(send.isError, true);
    assert.match(send.text, /not linked/);
  } finally {
    await client.close();
  }
});
