// WhatsApp connection: links to your account as a companion device (like WhatsApp Web)
// and mirrors incoming chats, contacts and messages into the local store.
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import makeWASocket, { Browsers, DisconnectReason, fetchLatestWaWebVersion, useMultiFileAuthState } from 'baileys';

// Never log to stdout: the MCP server speaks JSON-RPC there.
// Set WHATSAPP_MCP_DEBUG_LOG to a file path to capture the protocol log (it contains key material).
const silent = process.env.WHATSAPP_MCP_DEBUG_LOG
  ? pino({ level: 'debug' }, pino.destination({ dest: process.env.WHATSAPP_MCP_DEBUG_LOG, sync: true }))
  : pino({ level: 'silent' });

export function isPaired(dir) {
  try {
    // me alone is not enough: requesting a pairing code sets it before the phone confirms.
    return !!JSON.parse(fs.readFileSync(path.join(dir, 'auth', 'creds.json'), 'utf8')).account;
  } catch {
    return false;
  }
}

/**
 * Start (and keep alive) the WhatsApp connection.
 * `client.status` is one of: connecting | open | closed | logged_out | replaced.
 * @param {{ dir: string, store: import('./store.js').Store, onQr?: (qr: string) => void, log?: (msg: string) => void }} opts
 */
export async function startWhatsApp({ dir, store, onQr, codePairing = false, log = () => {} }) {
  const authDir = path.join(dir, 'auth');
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const version = await fetchLatestWaWebVersion()
    .then((r) => r.version)
    .catch(() => undefined);

  const client = { status: 'connecting', sock: null, stopped: false, lastActivity: Date.now() };
  let attempts = 0;
  let retryTimer = null;

  const connect = () => {
    clearTimeout(retryTimer);
    if (client.stopped) return;
    client.status = 'connecting';
    const sock = makeWASocket({
      auth: state,
      ...(version ? { version } : {}),
      logger: silent,
      // A desktop identity is what unlocks full history sync. WhatsApp closes the connection
      // during registration for the macOS and Windows desktop identities, so use the Ubuntu one.
      // Linking with a phone-number code is only accepted from a browser identity.
      browser: codePairing ? Browsers.ubuntu('Chrome') : Browsers.ubuntu('Desktop'),
      syncFullHistory: true,
      markOnlineOnConnect: false, // keep phone notifications working
    });
    client.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr) onQr?.(qr);
      if (connection === 'open') {
        attempts = 0;
        client.status = 'open';
        log('connected to WhatsApp');
        // Group chats arrive without their subject in some sync paths; fetch the names once.
        sock
          .groupFetchAllParticipating()
          .then((groups) => store.batch(() => Object.values(groups).forEach((g) => store.upsertChat({ id: g.id, name: g.subject }))))
          .catch(() => {});
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          client.status = 'logged_out';
          fs.rmSync(authDir, { recursive: true, force: true }); // stale credentials cannot be reused
          log('logged out - link the device again with `npx -y github:Ashley-Pettit/whatsapp-for-claude login`');
        } else if (code === DisconnectReason.connectionReplaced) {
          client.status = 'replaced';
          log('another session took over this linked device; not reconnecting');
        } else {
          client.status = 'closed';
          const restart = code === DisconnectReason.restartRequired; // normal right after pairing
          const delay = restart ? 0 : Math.min(30_000, 1000 * 2 ** attempts++);
          if (!restart) log(`connection closed (${lastDisconnect?.error?.message ?? 'unknown reason'}); retrying in ${delay / 1000}s`);
          retryTimer = setTimeout(connect, delay);
          retryTimer.unref();
        }
      }
    });

    const safely = (fn) => (arg) => {
      try {
        store.batch(() => fn(arg));
        client.lastActivity = Date.now();
      } catch (err) {
        log(`store error: ${err.message}`);
      }
    };

    sock.ev.on(
      'messaging-history.set',
      safely(({ chats, contacts, messages, lidPnMappings }) => {
        (lidPnMappings ?? []).forEach((m) => store.learnMapping(m.lid, m.pn));
        contacts.forEach((c) => store.upsertContact(c));
        chats.forEach((c) => store.upsertChat(c));
        messages.forEach((m) => store.upsertMessage(m));
      }),
    );
    sock.ev.on('lid-mapping.update', safely((m) => store.learnMapping(m.lid, m.pn)));
    sock.ev.on('messages.upsert', safely(({ messages }) => messages.forEach((m) => store.upsertMessage(m))));
    sock.ev.on('contacts.upsert', safely((contacts) => contacts.forEach((c) => store.upsertContact(c))));
    sock.ev.on('contacts.update', safely((contacts) => contacts.forEach((c) => store.upsertContact(c))));
    sock.ev.on('chats.upsert', safely((chats) => chats.forEach((c) => store.upsertChat(c))));
    sock.ev.on('chats.update', safely((chats) => chats.forEach((c) => store.upsertChat(c))));
    sock.ev.on('groups.upsert', safely((groups) => groups.forEach((g) => store.upsertChat({ id: g.id, name: g.subject }))));
    sock.ev.on('groups.update', safely((groups) => groups.forEach((g) => g.subject && store.upsertChat({ id: g.id, name: g.subject }))));
  };

  /** Reconnect now instead of waiting out the retry delay, or after another session replaced us. */
  client.wake = () => {
    if (!['closed', 'replaced'].includes(client.status)) return;
    attempts = 0;
    connect();
  };
  client.stop = () => {
    client.stopped = true;
    clearTimeout(retryTimer);
    client.sock?.end(undefined);
  };
  /** Resolve once connected; reject if that does not happen within `ms`. */
  client.waitUntilOpen = async (ms = 20_000) => {
    const deadline = Date.now() + ms;
    while (client.status !== 'open') {
      if (['logged_out', 'replaced'].includes(client.status) || Date.now() > deadline) {
        throw new Error(`WhatsApp is not connected (status: ${client.status})`);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  connect();
  return client;
}
