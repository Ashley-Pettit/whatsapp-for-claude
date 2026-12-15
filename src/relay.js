// Lets the other running copies of the connector use the one live WhatsApp connection.
// The holder listens on a local named pipe (Windows) or Unix socket and writes its address and a
// random token to relay.json in the private data directory. Nothing is exposed to the network.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const MAX_REQUEST = 256 * 1024;
const READY_MS = 3_000;
const infoFile = (dir) => path.join(dir, 'relay.json');

export function readRelay(dir) {
  try {
    return JSON.parse(fs.readFileSync(infoFile(dir), 'utf8'));
  } catch {
    return null;
  }
}

function socketAddress(dir) {
  if (process.platform === 'win32') return `\\\\.\\pipe\\whatsapp-for-claude-${crypto.randomUUID()}`;
  const local = path.join(dir, `relay-${process.pid}.sock`);
  if (Buffer.byteLength(local) < 100) return local; // Unix socket paths are limited to ~104 bytes
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wafc-')), 'r.sock');
}

/** Serve `handler(request) -> response` to other instances. Resolves to { close }. */
export async function startRelay(dir, handler) {
  const address = socketAddress(dir);
  const token = crypto.randomBytes(32).toString('hex');
  const valid = (given) =>
    typeof given === 'string' && given.length === token.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));

  const server = net.createServer((socket) => {
    let input = '';
    let handled = false;
    socket.setEncoding('utf8');
    socket.setTimeout(10_000, () => !handled && socket.destroy());
    socket.on('error', () => {});
    socket.write('ready\n'); // callers hold their request until they see this
    socket.on('data', async (chunk) => {
      if (handled) return;
      input += chunk;
      if (input.length > MAX_REQUEST) return socket.destroy();
      const end = input.indexOf('\n');
      if (end < 0) return;
      handled = true;
      let reply;
      try {
        const { token: given, ...request } = JSON.parse(input.slice(0, end));
        reply = valid(given) ? await handler(request) : { refused: true };
      } catch (err) {
        reply = { text: `Relay error: ${err.message}`, isError: true };
      }
      socket.end(`${JSON.stringify(reply)}\n`);
    });
  });

  const forget = () => {
    if (readRelay(dir)?.token === token) fs.rmSync(infoFile(dir), { force: true });
  };
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, resolve);
  });
  server.on('error', forget);
  server.unref();
  // Written to a temporary name first so nobody can read half a file.
  const tmp = `${infoFile(dir)}.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, address, token }), { mode: 0o600 });
  fs.renameSync(tmp, infoFile(dir));

  const close = () => {
    process.removeListener('exit', close);
    forget();
    server.close();
  };
  process.once('exit', close);
  return { close };
}

/**
 * Ask the holder to do something. The request only goes out once the holder says it is ready, so
 * a holder that is crashing or frozen never leaves a send in doubt. Resolves to one of:
 *   { reply }              it answered
 *   { unreachable, gone }  the request never reached it, so trying again is safe
 *                          (gone = nothing is listening at that address any more)
 *   { unknown }            it got the request but the answer never came back: do NOT retry a send
 */
export function callRelay({ address, token }, request, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    let requested = false;
    let output = '';
    const socket = net.connect(address);
    const finish = (result) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const lost = (code) =>
      finish(requested ? { unknown: true } : { unreachable: true, gone: code === 'ENOENT' || code === 'ECONNREFUSED' });
    let timer = setTimeout(() => lost(), READY_MS);
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      output += chunk;
      if (!output.includes('\n')) return;
      if (!requested) {
        requested = true;
        output = '';
        clearTimeout(timer);
        timer = setTimeout(() => lost(), timeoutMs);
        socket.write(`${JSON.stringify({ ...request, token })}\n`);
        return;
      }
      try {
        finish({ reply: JSON.parse(output) });
      } catch {
        finish({ unknown: true });
      }
    });
    socket.on('error', (err) => lost(err.code));
    socket.on('close', () => lost());
  });
}
