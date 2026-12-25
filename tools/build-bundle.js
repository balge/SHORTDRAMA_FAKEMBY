'use strict';

/**
 * Build an encrypted short-drama module bundle.
 *
 * Usage:
 *   BUNDLE_KEY=<64 hex chars | base64 of 32 bytes> \
 *     node tools/build-bundle.js --src <dir> --out <dir> --version <version> \
 *       [--files a.js,b.js]
 *
 * Outputs in --out:
 *   bundle.enc    AES-256-GCM encrypted bundle (see src/bundle.js)
 *   bundle.md5    md5 hex of bundle.enc + newline
 *   manifest.json plaintext metadata (no source, no key)
 */

const fs = require('node:fs');
const path = require('node:path');
const { encryptBundle, parseKey, md5Hex, sha256Hex } = require('../src/bundle');

function fail(message) {
  console.error(`build-bundle: error: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      fail(`unexpected argument: ${arg}`);
    }
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      args[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const name = arg.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        fail(`missing value for --${name}`);
      }
      args[name] = value;
      i++;
    }
  }
  return args;
}

/**
 * Extract `id` and `version` from a module's WidgetMetadata declaration
 * with a regex over the source text following the WidgetMetadata keyword.
 * Returns { id, version } where either may be null if not found.
 */
function extractMetadata(source) {
  // Bundled modules may embed an inner sub-module metadata block before the
  // real entry metadata (and mention WidgetMetadata in probes/guards).
  // The entry metadata is the last dotted id with a version nearby.
  let last = null;
  for (const m of source.matchAll(
    /(?<![\w$])["']?id["']?\s*:\s*["'`]([^"'`]+)["'`]/g
  )) {
    if (!m[1].includes('.')) continue;
    const windowText = source.slice(m.index, m.index + 1000);
    const v = windowText.match(
      /(?<![\w$])["']?version["']?\s*:\s*["'`]([^"'`]+)["'`]/
    );
    if (v) last = { id: m[1], version: v[1] };
  }
  if (last) return last;

  const marker = source.indexOf('WidgetMetadata');
  if (marker === -1) {
    return { id: null, version: null };
  }
  const windowText = source.slice(marker, marker + 5000);
  const pick = (field) => {
    const re = new RegExp(
      `(?<![\\w$])["']?${field}["']?\\s*:\\s*["'\`]([^"'\`]+)["'\`]`
    );
    const m = windowText.match(re);
    return m ? m[1] : null;
  };
  return { id: pick('id'), version: pick('version') };
}

function main() {
  const keyStr = process.env.BUNDLE_KEY;
  if (!keyStr) {
    fail('BUNDLE_KEY environment variable is required');
  }
  let key;
  try {
    key = parseKey(keyStr);
  } catch (err) {
    fail(`BUNDLE_KEY is invalid: ${err.message}`);
  }

  const args = parseArgs(process.argv.slice(2));
  for (const required of ['src', 'out', 'version']) {
    if (!args[required]) {
      fail(`--${required} is required`);
    }
  }

  const srcDir = path.resolve(args.src);
  const outDir = path.resolve(args.out);
  const version = args.version;

  let stat;
  try {
    stat = fs.statSync(srcDir);
  } catch {
    fail(`--src directory does not exist: ${srcDir}`);
  }
  if (!stat.isDirectory()) {
    fail(`--src is not a directory: ${srcDir}`);
  }

  let files;
  if (args.files) {
    files = args.files.split(',').map((f) => f.trim()).filter(Boolean);
    if (files.length === 0) {
      fail('--files was given but contains no file names');
    }
  } else {
    files = fs.readdirSync(srcDir)
      .filter((name) => name.endsWith('.js'))
      .sort();
    if (files.length === 0) {
      fail(`no .js files found in --src directory: ${srcDir}`);
    }
  }

  const modules = [];
  for (const file of files) {
    const filePath = path.resolve(srcDir, file);
    // Refuse to read outside the source directory.
    if (filePath !== srcDir && !filePath.startsWith(srcDir + path.sep)) {
      fail(`file escapes --src directory: ${file}`);
    }
    let source;
    try {
      source = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      fail(`cannot read module file ${file}: ${err.message}`);
    }

    const meta = extractMetadata(source);
    const baseName = path.basename(file).replace(/\.js$/, '');
    let id = meta.id;
    let moduleVersion = meta.version;
    if (!id) {
      id = baseName;
      console.error(
        `build-bundle: warning: ${file}: could not extract WidgetMetadata id, using file name "${id}"`
      );
    }
    if (!moduleVersion) {
      moduleVersion = 'unknown';
      console.error(
        `build-bundle: warning: ${file}: could not extract WidgetMetadata version, using "unknown"`
      );
    }

    modules.push({ id, file, version: moduleVersion, source });
  }

  const createdAt = new Date().toISOString();
  const bundleObj = { version, createdAt, modules };
  const encBuffer = encryptBundle(bundleObj, key);
  const bundleMd5 = md5Hex(encBuffer);
  const bundleSha256 = sha256Hex(encBuffer);

  const manifest = {
    version,
    createdAt,
    bundleMd5,
    bundleSha256,
    modules: modules.map((m) => ({
      id: m.id,
      file: m.file,
      version: m.version,
      sourceSha256: sha256Hex(Buffer.from(m.source, 'utf8')),
    })),
  };

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'bundle.enc'), encBuffer);
  fs.writeFileSync(path.join(outDir, 'bundle.md5'), `${bundleMd5}\n`, 'utf8');
  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  );

  console.log(`bundle version: ${version}`);
  console.log(`created at:     ${createdAt}`);
  console.log(`modules:        ${modules.length}`);
  for (const m of modules) {
    console.log(`  - ${m.id}@${m.version} (${m.file})`);
  }
  console.log(`bundle.md5:     ${bundleMd5}`);
  console.log(`bundle sha256:  ${bundleSha256}`);
  console.log(`output dir:     ${outDir}`);
}

if (require.main === module) {
  main();
}

module.exports = { extractMetadata, parseArgs };
