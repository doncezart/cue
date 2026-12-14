// Release build: one exe on Windows, an AppImage on Linux. Rust keeps the source paths of every crate in the exe (for panic messages), which
// would put your Windows user name in a file you share. This maps them to neutral names first.
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const remap = [[homedir(), '~'], [process.env.CARGO_HOME, 'cargo'], [process.env.CARGO_TARGET_DIR, 'target'], [root, 'cue']]
  .filter(([from]) => from)
  .map(([from, to]) => `--remap-path-prefix=${resolve(from)}=${to}`); // the last match wins

const r = spawnSync(process.execPath, [resolve(root, 'node_modules/@tauri-apps/cli/tauri.js'), 'build', ...(process.platform === 'linux' ? ['--bundles', 'appimage'] : ['--no-bundle'])], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: remap.join('\x1f') },
});
process.exit(r.status ?? 1);
