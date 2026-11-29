import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModFile } from '../../shared/types';
import { t } from '../../shared/i18n';
import { hashFile, verify } from './downloader';
import { STAGED_PREFIX } from './installer';

export async function directoryHash(dir: string): Promise<string> {
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort();
  const hash = createHash('sha256');
  for (const rel of files) {
    hash.update(JSON.stringify([rel, await hashFile(path.join(dir, rel), 'sha256')]) + '\n');
  }
  return hash.digest('hex');
}

export function localPath(file: ModFile) {
  if (file.url.startsWith(STAGED_PREFIX)) return file.url.slice(STAGED_PREFIX.length);
  if (file.url.startsWith('file:')) return fileURLToPath(file.url);
}

export function localKind(file: ModFile): 'file' | 'directory' {
  if (file.url.startsWith(STAGED_PREFIX) || file.directoryHash) return 'directory';
  return file.size === undefined && !Object.values(file.hashes).some(Boolean) ? 'directory' : 'file';
}

export async function checkLocalInput(file: ModFile, candidate: string, replacement = false) {
  const st = await fs.stat(candidate);
  const mismatch = () => new Error(t('Выбранный файл или папка не соответствует коллекции: {0}', file.filename));
  if (st.isDirectory()) {
    if (localKind(file) !== 'directory') throw mismatch();
    if (file.directoryHash) {
      if (await directoryHash(candidate) !== file.directoryHash) throw mismatch();
    } else if (replacement && path.basename(candidate).toLowerCase() !== file.filename.toLowerCase()) throw mismatch();
  } else {
    if (!st.isFile() || file.directoryHash || file.url.startsWith(STAGED_PREFIX) || (file.size !== undefined && file.size !== st.size)) throw mismatch();
    const result = await verify(candidate, file.hashes);
    if (replacement && result === 'none' && path.basename(candidate).toLowerCase() !== file.filename.toLowerCase()) throw mismatch();
  }
}
