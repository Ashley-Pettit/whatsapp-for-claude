// Only one process may hold the WhatsApp connection: two sockets using the same linked-device
// credentials knock each other offline. Extra instances fall back to read-only mode.
import fs from 'node:fs';
import path from 'node:path';

export function acquireLock(dir) {
  const file = path.join(dir, 'connection.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      const release = () => {
        try {
          if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.unlinkSync(file);
        } catch {}
      };
      process.once('exit', release);
      return { acquired: true, release };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      if (pid && isAlive(pid)) return { acquired: false, pid };
      fs.rmSync(file, { force: true }); // stale lock from a crashed process
    }
  }
  return { acquired: false };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
