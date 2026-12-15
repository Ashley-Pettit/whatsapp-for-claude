// Decides how this copy of the connector reaches WhatsApp:
//   live      it holds the connection itself
//   shared    another running Claude app holds it; sends are passed to that one
//   unpaired  no phone is linked yet
// It moves between these on its own, so nobody has to restart Claude when another app closes.
import { acquireLock, breakLock, lockHolder } from './lock.js';
import { callRelay, readRelay, startRelay } from './relay.js';
import { isPaired, startWhatsApp } from './wa.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FALLBACK =
  'If you can control the WhatsApp desktop app or WhatsApp Web, offer to send it from there instead.';

export class Connection {
  /** @param {{ dir: string, store: import('./store.js').Store, deliver: (client: any, req: {to: string, message: string}) => Promise<{text: string, isError?: boolean}>, unpairedHelp: string, log: (m: string) => void, pollMs?: number, patienceMs?: number }} opts */
  constructor({ dir, store, deliver, unpairedHelp, log, pollMs = 15_000, patienceMs = 8_000 }) {
    Object.assign(this, { dir, store, deliver, unpairedHelp, log, patienceMs });
    this.mode = 'starting';
    this.client = null;
    this.timer = setInterval(() => this.refresh().catch((err) => log(err.message)), pollMs);
    this.timer.unref();
  }

  /** Re-check who holds the connection, taking it if it is free. Calls never overlap. */
  refresh() {
    this.refreshing ??= this.#refresh().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  async #refresh() {
    if (this.client) {
      if (this.client.status === 'logged_out') this.#stepDown('the phone unlinked this device');
      else if (!this.lock.held()) this.#stepDown('another instance took the connection over');
      else return;
    }
    if (!isPaired(this.dir)) return this.#setMode('unpaired');
    const lock = acquireLock(this.dir);
    if (!lock.acquired) return this.#setMode('shared');
    try {
      this.store.reload(); // pick up what the previous holder learned
      this.client = await startWhatsApp({ dir: this.dir, store: this.store, log: this.log });
      this.lock = lock;
    } catch (err) {
      lock.release();
      this.#setMode('shared');
      throw err;
    }
    this.#setMode('live');
    // If this fails we can still send; only the other instances lose out.
    this.relay = await startRelay(this.dir, (req) => this.#serve(req)).catch((err) => {
      this.log(`cannot share the connection: ${err.message}`);
      return null;
    });
  }

  #setMode(mode) {
    if (mode !== this.mode) this.log(`mode: ${mode}`);
    this.mode = mode;
  }

  #stepDown(reason) {
    this.log(`giving up the connection: ${reason}`);
    this.relay?.close();
    this.client.stop();
    this.lock.release();
    this.relay = this.client = this.lock = null;
  }

  /** Requests from other instances. `retry` tells them to look again for the current holder. */
  async #serve(req) {
    if (!this.client) return { retry: true };
    if (req.op === 'status') return { status: this.client.status };
    if (req.op === 'send') return this.deliver(this.client, req);
    return { text: `Unknown request "${req.op}"`, isError: true };
  }

  async send({ to, message }) {
    const deadline = Date.now() + this.patienceMs;
    let misses = 0;
    do {
      await this.refresh();
      if (this.mode === 'unpaired') return { text: this.unpairedHelp, isError: true };
      if (this.client) return this.deliver(this.client, { to, message });
      const relay = readRelay(this.dir);
      if (relay && relay.pid === lockHolder(this.dir)) {
        const { reply, unknown, gone } = await callRelay(relay, { op: 'send', to, message });
        if (unknown) {
          return {
            text: 'The Claude app holding the WhatsApp connection stopped responding part-way, so this message may or may not have been sent. Do not resend it yet: check the chat with whatsapp_read_messages first.',
            isError: true,
          };
        }
        if (reply && !reply.retry && !reply.refused) return reply;
        // The holder removes its address when it exits cleanly. An address with nothing behind it
        // means it crashed and its process id now belongs to some other program.
        if (gone && ++misses >= 3) breakLock(this.dir, relay.pid);
      }
      await sleep(400);
    } while (Date.now() < deadline);
    return {
      text: `Message was not sent. Another Claude app (process ${lockHolder(this.dir)}) holds the WhatsApp connection and is not accepting messages from this one, most likely because it is still running an older version of this connector. Restarting that app fixes it for good. ${FALLBACK}`,
      isError: true,
    };
  }

  async describe() {
    await this.refresh();
    if (this.mode === 'unpaired') return `not linked. ${this.unpairedHelp}`;
    if (this.client) return this.client.status;
    const relay = readRelay(this.dir);
    if (relay && relay.pid === lockHolder(this.dir)) {
      const { reply } = await callRelay(relay, { op: 'status' }, 5_000);
      if (reply?.status) return `${reply.status} (shared with another running Claude app; sending works from here too)`;
    }
    return 'read-only for now (another running Claude app holds the connection and is not sharing it; restart that app if this persists)';
  }

  stop() {
    clearInterval(this.timer);
    if (this.client) this.#stepDown('shutting down');
  }
}
