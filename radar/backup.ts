// Backup copy (owner, 1 Dec): the essentials of every run also go to a public GitHub branch
// (backup-<part>), served free by raw.githubusercontent.com without our Worker. The app and site
// switch to it, tagged "backup", when the Worker refuses or is slow. Only small files: the radar /
// satellite / lightning sheets (a few pictures a frame), lightning and snow files, and the lists.
import fs from "node:fs";
import path from "node:path";
const DIR = process.env.BACKUP_DIR || "../backup-out";
const ESSENTIAL = /(^|\/)sheet\d+\.webp$|^lists\/done-|^lightning\/|^snowcover\/|^rowsbak\//;
export function backupKeep(Key: string, body: Buffer | string) {
  if (!ESSENTIAL.test(Key)) return;
  try {
    const p = path.join(DIR, Key);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  } catch (e) { console.warn("backup", Key, String(e).slice(0, 120)); }
}
