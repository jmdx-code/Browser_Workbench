import { build as esbuild } from 'esbuild';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginsRoot = path.join(rootDir, 'plugins');
const outServerRoot = path.join(rootDir, 'dist', 'src', 'builtin-plugins');
const outUiRoot = path.join(rootDir, 'web', 'plugins');

const argv = process.argv.slice(2);
const onlyIdx = argv.indexOf('--only');
const onlyPluginId = onlyIdx >= 0 ? argv[onlyIdx + 1]?.trim() : undefined;
const deployExternal = argv.includes('--deploy-external');

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function copyStaticUiFiles(srcDir, dstDir) {
  await mkdir(dstDir, { recursive: true });
  for (const entry of await readdir(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyStaticUiFiles(srcPath, dstPath);
    } else if (!/\.(ts|tsx|mts)$/i.test(entry.name)) {
      await cp(srcPath, dstPath, { force: true });
    }
  }
}

async function buildOnePlugin(pluginDir) {
  const manifestPath = path.join(pluginDir, 'plugin.manifest.json');
  const rawManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const pluginId = String(rawManifest.id || path.basename(pluginDir));

  const serverEntryTs = path.join(pluginDir, 'server', 'index.ts');
  const serverEntryJs = path.join(pluginDir, 'server', 'index.js');
  const serverOutDir = path.join(outServerRoot, pluginId);
  await rm(serverOutDir, { recursive: true, force: true });
  await mkdir(serverOutDir, { recursive: true });

  const entrySource = (await exists(serverEntryTs))
    ? serverEntryTs
    : (await exists(serverEntryJs))
      ? serverEntryJs
      : null;
  if (!entrySource) {
    throw Error(`Missing server entry for plugin ${pluginId}`);
  }

  const outEntryRel = String(rawManifest.entry || 'server.mjs');
  const outEntryAbs = path.resolve(serverOutDir, outEntryRel);
  await mkdir(path.dirname(outEntryAbs), { recursive: true });

  await esbuild({
    entryPoints: [entrySource],
    outfile: outEntryAbs,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['node:*'],
    sourcemap: false,
    logLevel: 'silent',
  });
  await writeFile(
    path.join(serverOutDir, 'plugin.manifest.json'),
    JSON.stringify(rawManifest, null, 2),
    'utf8',
  );

  const uiSrcDir = path.join(pluginDir, 'ui');
  const uiOutDir = path.join(outUiRoot, pluginId, 'ui');
  await rm(path.join(outUiRoot, pluginId), { recursive: true, force: true });
  if (await exists(uiSrcDir)) {
    await copyStaticUiFiles(uiSrcDir, uiOutDir);
    const uiEntryCandidates = ['app.tsx', 'app.ts', 'main.tsx', 'main.ts'];
    for (const candidate of uiEntryCandidates) {
      const uiEntry = path.join(uiSrcDir, candidate);
      if (await exists(uiEntry)) {
        await esbuild({
          entryPoints: [uiEntry],
          outfile: path.join(uiOutDir, 'app.js'),
          bundle: true,
          platform: 'browser',
          format: 'iife',
          target: 'chrome125',
          jsx: 'automatic',
          sourcemap: false,
          logLevel: 'silent',
        });
        break;
      }
    }
  }

  if (deployExternal) {
    const appData =
      process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
    const externalDir = path.join(appData, 'Browser Workbench', 'data', 'plugins', pluginId);
    await rm(externalDir, { recursive: true, force: true });
    await cp(serverOutDir, externalDir, { recursive: true });
    if (await exists(uiOutDir)) {
      await cp(uiOutDir, path.join(externalDir, 'ui'), { recursive: true });
    }
  }

  return pluginId;
}

if (!(await exists(pluginsRoot))) {
  console.log('No plugins/ directory found; skipping plugin build.');
  process.exit(0);
}

if (!onlyPluginId) {
  await rm(outServerRoot, { recursive: true, force: true });
  await rm(outUiRoot, { recursive: true, force: true });
}

const built = [];
for (const entry of await readdir(pluginsRoot, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  if (onlyPluginId && entry.name !== onlyPluginId) continue;
  const pluginDir = path.join(pluginsRoot, entry.name);
  if (!(await exists(path.join(pluginDir, 'plugin.manifest.json')))) continue;
  built.push(await buildOnePlugin(pluginDir));
}

if (onlyPluginId && built.length === 0) {
  throw Error(`Plugin not found: ${onlyPluginId}`);
}
console.log(`Built ${built.length} plugin(s): ${built.join(', ') || '(none)'}`);
