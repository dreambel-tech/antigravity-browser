#!/usr/bin/env node
/**
 * Verifies that all version declarations across the plugin and extension
 * are UTF-8 (without BOM) and strictly aligned to the same semver version.
 * Zero third-party dependencies (Node.js built-ins only).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readJsonStrict(filePath, label) {
  const raw = fs.readFileSync(filePath);
  if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    throw new Error(`${label} must not contain a UTF-8 BOM.`);
  }
  return JSON.parse(raw.toString('utf8'));
}

/**
 * Collects and verifies aligned versions across all 5 canonical manifests/constants.
 *
 * @param {{ rootDir?: string, expectedTag?: string | null }} [options]
 * @returns {Promise<{ version: string, sources: Record<string, string> }>}
 */
export async function verifyVersionAlignment({
  rootDir = DEFAULT_ROOT_DIR,
  expectedTag = null,
} = {}) {
  const pluginJson = readJsonStrict(path.join(rootDir, 'plugin.json'), 'plugin.json');
  const manifestJson = readJsonStrict(
    path.join(rootDir, 'extension', 'public', 'manifest.json'),
    'extension/public/manifest.json'
  );
  const pkgJson = readJsonStrict(
    path.join(rootDir, 'extension', 'package.json'),
    'extension/package.json'
  );
  const lockJson = readJsonStrict(
    path.join(rootDir, 'extension', 'package-lock.json'),
    'extension/package-lock.json'
  );

  const constantsUrl = pathToFileURL(
    path.join(rootDir, 'scripts', 'shared', 'constants.mjs')
  ).href;
  const { SERVER_INFO } = await import(`${constantsUrl}?t=${Date.now()}`);

  const sources = {
    'plugin.json': String(pluginJson.version ?? ''),
    'extension/public/manifest.json': String(manifestJson.version ?? ''),
    'extension/package.json': String(pkgJson.version ?? ''),
    'extension/package-lock.json (version)': String(lockJson.version ?? ''),
    'extension/package-lock.json (packages[""].version)': String(
      lockJson.packages?.['']?.version ?? ''
    ),
    'scripts/shared/constants.mjs (SERVER_INFO.version)': String(
      SERVER_INFO?.version ?? ''
    ),
  };

  const versions = Object.values(sources);
  const expected = sources['plugin.json'];

  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(expected)) {
    throw new Error(`Invalid semver version in plugin.json: "${expected}"`);
  }

  const mismatches = Object.entries(sources).filter(([, value]) => value !== expected);
  if (mismatches.length > 0 || versions.some((v) => !v)) {
    const details = Object.entries(sources)
      .map(([file, ver]) => `  - ${file}: ${ver || '(missing)'}`)
      .join('\n');
    throw new Error(`Version mismatch detected across repository files:\n${details}`);
  }

  if (expectedTag) {
    const normalizedTag = String(expectedTag).trim().replace(/^v/, '');
    if (normalizedTag !== expected) {
      throw new Error(
        `Release tag "${expectedTag}" does not match aligned version "${expected}".`
      );
    }
  }

  return { version: expected, sources };
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() ===
    fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  const tagIdx = process.argv.indexOf('--tag');
  const expectedTag = tagIdx >= 0 ? process.argv[tagIdx + 1] ?? null : null;

  verifyVersionAlignment({ expectedTag })
    .then(({ version, sources }) => {
      process.stdout.write(
        `Version alignment OK (${version}) across ${Object.keys(sources).length} declarations.\n`
      );
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
