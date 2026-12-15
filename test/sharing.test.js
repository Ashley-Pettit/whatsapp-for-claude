// Several Claude apps on one computer, one WhatsApp connection.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { callRelay, readRelay } from '../src/relay.js';
import { Store } from '../src/store.js';

const ALICE = '61400000001@s.whatsapp.net';
const here = (p) => new URL(p, import.meta.url);

function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-share-'));
  const store = new Store(dir);
  store.upsertContact({ id: ALICE, name: 'Alice Example' });
  store.close();
  return dir;
}

async function app(t, dir) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', here('../test-support/fake-whatsapp.js').href, fileURLToPath(here('../src/server.js'))],
    env: { ...process.env, WHATSAPP_MCP_DIR: dir },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  t.after(() => client.close().catch(() => {}));
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    return { text: res.content[0].text, isError: !!res.isError };
  };
  return {
    pid: transport.pid,
    close: () => client.close(),
    status: async () => (await call('whatsapp_status')).text,
    send: (message, to = 'Alice Example') => call('whatsapp_send_message', { to, message }),
  };
}

const events = (dir, kind) =>
  fs.readFileSync(path.join(dir, 'fake.log'), 'utf8').split('\n').filter((l) => l.split(' ')[1] === kind);

test('a second app sends through the one that is connected', async (t) => {
  const dir = home();
  const a = await app(t, dir);
  assert.match(await a.status(), /Connection: open\n/);
  const b = await app(t, dir);
  assert.match(await b.status(), /open \(shared with another running Claude app/);
  const text = 'line one\n\n"quoted" 👍 line two';
  const sent = await b.send(text);
  assert.deepEqual([sent.isError, sent.text], [false, `Sent to Alice Example (${ALICE}).`]);
  assert.equal(events(dir, 'connect').length, 1, 'only one WhatsApp connection is ever opened');
  assert.match(fs.readFileSync(path.join(dir, 'fake.log'), 'utf8'), new RegExp(`${a.pid} send ${ALICE} line one`));
  assert.match((await b.send('hi', 'Nobody')).text, /No chat or contact matches/);
});

test('the second app takes over when the first one closes', async (t) => {
  const dir = home();
  const a = await app(t, dir);
  await a.status();
  const b = await app(t, dir);
  await b.status();
  await a.close();
  assert.equal((await b.send('after close')).isError, false);
  assert.equal(events(dir, 'send')[0], `${b.pid} send ${ALICE} after close`);
});

test('the second app takes over when the first one crashes', async (t) => {
  const dir = home();
  const a = await app(t, dir);
  await a.status();
  const [b, c] = [await app(t, dir), await app(t, dir)];
  await Promise.all([b.status(), c.status()]);
  process.kill(a.pid, 'SIGKILL');
  const results = await Promise.all([b.send('from b'), c.send('from c')]);
  assert.deepEqual(results.map((r) => r.text), Array(2).fill(`Sent to Alice Example (${ALICE}).`));
  assert.equal(events(dir, 'send').length, 2);
  assert.equal(events(dir, 'connect').length, 2, 'only one survivor connects');
});

test('never resends when the holder dies part-way through a send', async (t) => {
  const dir = home();
  const a = await app(t, dir);
  await a.status();
  const b = await app(t, dir);
  const res = await b.send('crash');
  assert.equal(res.isError, true);
  assert.match(res.text, /may or may not have been sent/);
  assert.equal(events(dir, 'send').length, 1);
});

test('recovers when a crashed holder\'s process id was reused by another program', async (t) => {
  const dir = home();
  fs.writeFileSync(path.join(dir, 'connection.lock'), String(process.pid));
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\wafc-gone' : path.join(dir, 'gone.sock');
  fs.writeFileSync(path.join(dir, 'relay.json'), JSON.stringify({ pid: process.pid, address, token: 'x' }));
  const b = await app(t, dir);
  assert.equal((await b.send('hello')).isError, false);
});

test('explains itself when the holder is an older version', async (t) => {
  const dir = home();
  fs.writeFileSync(path.join(dir, 'connection.lock'), String(process.pid)); // alive, but shares nothing
  const b = await app(t, dir);
  const res = await b.send('hello');
  assert.equal(res.isError, true);
  assert.match(res.text, /not sent[\s\S]*older version[\s\S]*WhatsApp desktop app/);
  assert.equal(fs.existsSync(path.join(dir, 'fake.log')), false);
});

test('picks up a phone linked while Claude is running', async (t) => {
  const dir = home();
  fs.writeFileSync(path.join(dir, 'unpaired'), '');
  const a = await app(t, dir);
  assert.match((await a.send('hi')).text, /not linked/);
  fs.rmSync(path.join(dir, 'unpaired'));
  assert.equal((await a.send('hi')).isError, false);
});

test('the relay refuses callers without the token', async (t) => {
  const dir = home();
  const a = await app(t, dir);
  await a.status();
  const relay = readRelay(dir);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'relay.json')).mode & 0o077, 0);
  const { reply } = await callRelay({ ...relay, token: 'f'.repeat(64) }, { op: 'send', to: ALICE, message: 'no' });
  assert.deepEqual(reply, { refused: true });
  assert.equal(events(dir, 'send').length, 0);
});

test('only one of many instances wins a crashed lock', async () => {
  const run = promisify(execFile);
  const script = `import { acquireLock } from ${JSON.stringify(here('../src/lock.js').href)};
    while (Date.now() < Number(process.argv[2])) {}
    console.log(acquireLock(process.argv[1]).acquired); setTimeout(() => {}, 1500);`;
  for (let round = 0; round < 4; round++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-lock-'));
    fs.writeFileSync(path.join(dir, 'connection.lock'), '999999999');
    const at = String(Date.now() + 700);
    const out = await Promise.all(
      Array.from({ length: 8 }, () => run(process.execPath, ['--input-type=module', '-e', script, dir, at])),
    );
    assert.equal(out.filter((o) => o.stdout.trim() === 'true').length, 1);
  }
});
