import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(scriptDir, '../../web');
const serviceWorkerPath = path.join(webDir, 'sw.js');
const files = [];

async function collectFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const filePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(filePath);
    } else if (entry.isFile() && path.resolve(filePath) !== serviceWorkerPath) {
      files.push(filePath);
    }
  }
}

await collectFiles(webDir);
const hash = createHash('sha256');
for (const filePath of files) {
  hash.update(path.relative(webDir, filePath).replaceAll(path.sep, '/'));
  hash.update('\0');
  hash.update(await readFile(filePath));
}
const version = hash.digest('hex').slice(0, 16);
const source = await readFile(serviceWorkerPath, 'utf8');
const cacheNamePattern = /^const CACHE_NAME = 'classifield-network-[^']+';/m;
if (!cacheNamePattern.test(source)) throw new Error('Não foi possível encontrar CACHE_NAME em web/sw.js');
const updated = source.replace(cacheNamePattern, `const CACHE_NAME = 'classifield-network-${version}';`);
if (source !== updated) await writeFile(serviceWorkerPath, updated);
console.log(`Cache web atualizado: classifield-network-${version}`);