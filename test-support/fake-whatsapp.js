// Loaded with `node --import` so the real server runs against a pretend WhatsApp.
// Every connect and send is appended to fake.log, so tests can count them.
import { registerHooks } from 'node:module';

const source = `
import fs from 'node:fs';
import path from 'node:path';
export const isPaired = (dir) => !fs.existsSync(path.join(dir, 'unpaired'));
export async function startWhatsApp({ dir }) {
  const note = (line) => fs.appendFileSync(path.join(dir, 'fake.log'), process.pid + ' ' + line + '\\n');
  note('connect');
  const client = { status: 'open', stop() { note('stop'); }, wake() {}, waitUntilOpen: async () => {} };
  client.sock = {
    onWhatsApp: async (jid) => [{ exists: true, jid }],
    sendMessage: async (jid, { text }) => {
      note('send ' + jid + ' ' + text);
      if (text === 'crash') process.kill(process.pid, 'SIGKILL');
      return { key: { remoteJid: jid, id: 'S' + Date.now(), fromMe: true }, messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: text } };
    },
  };
  return client;
}`;

registerHooks({
  load(url, context, next) {
    return url.endsWith('/src/wa.js') ? { format: 'module', shortCircuit: true, source } : next(url, context);
  },
});
