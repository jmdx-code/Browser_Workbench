import { build } from 'esbuild';
import { clearGeneratedDirectory } from './generated-output.mjs';
import { mkdir, copyFile, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
const manifest = JSON.parse(await readFile('extension/manifest.json', 'utf8'));
const sharedExtVersionSource = await readFile('src/shared/software-update.ts', 'utf8');
if (!sharedExtVersionSource.includes(`EXTENSION_VERSION = '${manifest.version}'`)) {
  throw Error(
    `EXTENSION_VERSION_SYNC_MISMATCH: src/shared/software-update.ts must match extension/manifest.json (${manifest.version})`,
  );
}
const identity = JSON.parse(await readFile('config/extension-identity.json', 'utf8'));
const id = createHash('sha256')
  .update(Buffer.from(manifest.key, 'base64'))
  .digest('hex')
  .slice(0, 32)
  .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
if (id !== identity.extensionId) throw Error('EXTENSION_IDENTITY_MISMATCH');
await clearGeneratedDirectory('extension-build');
await mkdir('extension-build', { recursive: true });
await build({
  entryPoints: ['extension/worker.ts', 'extension/options.ts'],
  outdir: 'extension-build',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome125',
  sourcemap: true,
  define: { __BUNDLED_EXTENSION_VERSION__: JSON.stringify(manifest.version) },
});
async function buildPluginTabWorkers() {
  const workersOutDir = path.join('extension-build', 'workers');
  await mkdir(workersOutDir, { recursive: true });
  let pluginEntries;
  try {
    pluginEntries = await readdir('plugins', { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return 0;
    throw error;
  }
  let count = 0;
  for (const pluginEntry of pluginEntries) {
    if (!pluginEntry.isDirectory()) continue;
    const pluginDir = path.join('plugins', pluginEntry.name);
    let pluginId = pluginEntry.name;
    try {
      const manifestRaw = JSON.parse(
        await readFile(path.join(pluginDir, 'plugin.manifest.json'), 'utf8'),
      );
      if (typeof manifestRaw?.id === 'string' && manifestRaw.id.trim()) {
        pluginId = manifestRaw.id.trim();
      }
    } catch {
      // Fall back to directory name when manifest is absent or unreadable.
    }
    const browserDir = path.join(pluginDir, 'browser');
    let browserFiles;
    try {
      browserFiles = await readdir(browserDir, { withFileTypes: true });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
        continue;
      throw error;
    }
    for (const fileEntry of browserFiles) {
      if (!fileEntry.isFile()) continue;
      const name = fileEntry.name;
      if (
        !name.endsWith('.ts') ||
        name.endsWith('.test.ts') ||
        name.endsWith('.d.ts') ||
        name.startsWith('_')
      ) {
        continue;
      }
      const basename = name.slice(0, -'.ts'.length);
      await build({
        entryPoints: [path.join(browserDir, name)],
        outfile: path.join(workersOutDir, `${pluginId}--${basename}.js`),
        bundle: true,
        format: 'iife',
        platform: 'browser',
        target: 'chrome125',
        sourcemap: false,
      });
      count += 1;
    }
  }
  return count;
}
const workerCount = await buildPluginTabWorkers();
for (const file of ['manifest.json', 'options.html'])
  await copyFile('extension/' + file, 'extension-build/' + file);
for (const size of [16, 32, 48, 128])
  await copyFile(`build/icon-${size}.png`, `extension-build/icon-${size}.png`);
console.log(`Formal bridge built; fixed ID: ${id}; tab workers: ${workerCount}`);
