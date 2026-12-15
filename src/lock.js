// Only one process may hold the WhatsApp connection: two sockets using the same linked-device
// credentials knock each other offline. Extra instances pass their sends to the holder (relay.js)
// and take the lock over when the holder goes away (connection.js).
import fs from 'node:fs';
import path from 'node:path';

const BREAK_STALE_MS = 10_000;
const lockFile = (dir) => path.join(dir, 'connection.lock');

/** Process id in the lock file, or null when nobody holds it. */
export function lockHolder(dir) {
  try {
    return Number(fs.readFileSync(lockFile(dir), 'utf8')) || null;
  } catch {
    return null;
  }
}

export function acquireLock(dir) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (create(dir)) {
      const held = () => lockHolder(dir) === process.pid;
      const release = () => {
        process.removeListener('exit', release);
        try {
          if (held()) fs.unlinkSync(lockFile(dir));
        } catch {}
      };
      process.once('exit', release);
      return { acquired: true, held, release };
    }
    const pid = lockHolder(dir);
    if (pid ? isAlive(pid) : beingWritten(dir)) return { acquired: false, pid };
    if (!breakLock(dir, pid)) return { acquired: false, pid }; // someone else is clearing it
  }
  return { acquired: false, pid: lockHolder(dir) };
}

/**
 * Remove a dead holder's lock. Several instances can notice a crash at the same moment, so
 * clearing is itself guarded: otherwise the slower one could delete the faster one's new lock.
 */
export function breakLock(dir, expectedPid) {
  const guard = `${lockFile(dir)}.break`;
  try {
    if (Date.now() - fs.statSync(guard).mtimeMs > BREAK_STALE_MS) fs.rmSync(guard, { force: true });
  } catch {}
  try {
    fs.writeFileSync(guard, String(process.pid), { flag: 'wx' });
  } catch {
    return false;
  }
  try {
    if (lockHolder(dir) === expectedPid && (expectedPid || !beingWritten(dir))) fs.rmSync(lockFile(dir), { force: true });
    return true;
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

/** A new lock is empty for an instant before its process id lands: that is not a dead holder. */
function beingWritten(dir) {
  try {
    return Date.now() - fs.statSync(lockFile(dir)).mtimeMs < BREAK_STALE_MS;
  } catch {
    return false;
  }
}

function create(dir) {
  try {
    fs.writeFileSync(lockFile(dir), String(process.pid), { flag: 'wx' });
    return true;
  } catch (err) {
    // Windows reports EPERM/EBUSY for a file that is being deleted right now.
    if (['EEXIST', 'EPERM', 'EBUSY'].includes(err.code) && fs.existsSync(dir)) return false;
    throw err;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
