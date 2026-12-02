#!/usr/bin/env node
// One-time pairing: links this computer to your WhatsApp account as a companion device.
//   npm run login                      -> scan a QR code
//   npm run login -- --phone 61412345678 -> get an 8-character code to type on the phone
import qrcode from 'qrcode-terminal';
import { acquireLock } from './lock.js';
import { Store, dataDir } from './store.js';
import { isPaired, startWhatsApp } from './wa.js';

const phoneArg = process.argv.indexOf('--phone');
const phone = phoneArg > -1 ? (process.argv[phoneArg + 1] ?? '').replace(/\D/g, '') : null;
if (phoneArg > -1 && !phone) {
  console.error('Usage: npm run login -- --phone <number with country code, digits only>');
  process.exit(1);
}

const dir = dataDir();
const lock = acquireLock(dir);
if (!lock.acquired) {
  console.error(`The WhatsApp connector is already running (pid ${lock.pid}). Close Claude (or stop that process) and try again.`);
  process.exit(1);
}

const store = new Store(dir);
const alreadyPaired = isPaired(dir);
let codeRequested = false;

console.log(alreadyPaired ? 'Already linked - connecting to sync messages...' : 'Connecting to WhatsApp...');

const client = await startWhatsApp({
  dir,
  store,
  codePairing: !!phone,
  log: (msg) => console.log(`[whatsapp] ${msg}`),
  onQr: async (qr) => {
    if (phone) {
      if (codeRequested) return;
      codeRequested = true;
      const code = await client.sock.requestPairingCode(phone);
      console.log(`\nOn your phone: WhatsApp > Settings > Linked devices > Link a device > "Link with phone number instead".`);
      console.log(`Enter this code: ${code.slice(0, 4)}-${code.slice(4)}\n`);
    } else {
      console.log('\nOn your phone: WhatsApp > Settings > Linked devices > Link a device, then scan:\n');
      qrcode.generate(qr, { small: true });
    }
  },
});

// Wait for the link, then let the initial history sync settle before exiting.
const QUIET_MS = 20_000;
const MAX_SYNC_MS = 5 * 60_000;
let openedAt = null;
const timer = setInterval(() => {
  if (client.status === 'logged_out') {
    console.error('WhatsApp rejected the link. Run the login again.');
    process.exit(1);
  }
  if (client.status !== 'open') return;
  if (!openedAt) {
    openedAt = Date.now();
    console.log('Linked. Syncing your recent chats (this can take a few minutes; keep your phone online)...');
  }
  const { chats, messages } = store.stats();
  process.stdout.write(`\r  ${chats} chats, ${messages} messages synced   `);
  const quiet = Date.now() - Math.max(client.lastActivity, openedAt) > QUIET_MS;
  if (quiet || Date.now() - openedAt > MAX_SYNC_MS) {
    clearInterval(timer);
    client.stop();
    console.log('\nDone. You can now use the WhatsApp tools in Claude.');
    setTimeout(() => process.exit(0), 500);
  }
}, 1000);
