/**
 * Rust apps on the frameworks that people use, started as they do while they
 * develop. That takes cargo, and minutes to build them for the first time, so
 * NETBRIDGE_TEST_FRAMEWORKS has to have `rust` in it. The ones that reload need
 * cargo-watch (`cargo install cargo-watch`), and bacon (`cargo install bacon`).
 */
import { after, before, describe, it } from 'node:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { check } from './framework.mjs';
import { FIXTURES, ROOT, startOrigin } from './helpers.mjs';

const wanted = process.env.NETBRIDGE_TEST_FRAMEWORKS?.split(/[ ,]+/) ?? [];
const only = process.env.NETBRIDGE_TEST_ONLY;
const APPS = [
  { name: 'Axum', folder: 'axum' },
  { name: 'Actix Web', folder: 'actix' },
  { name: 'Rocket', folder: 'rocket' },
];
const COMMANDS = [
  { command: ['cargo', 'run'], reloads: false },
  { command: ['cargo', 'watch', '-x', 'run'], needs: 'cargo-watch' },
];

describe('an app on a Rust framework', { skip: !wanted.includes('rust') && 'NETBRIDGE_TEST_FRAMEWORKS has no rust in it' }, () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-rust-frameworks-')));
  // It stays for the next time, and all of the apps have the same one.
  const env = { CARGO_TARGET_DIR: path.join(ROOT, 'node_modules', '.cache', 'netbridge', 'rust', 'frameworks') };
  let origin;
  before(async () => {
    origin = await startOrigin();
  });
  after(async () => {
    await origin?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const { name, folder } of APPS) {
    for (const [i, { command, needs, reloads }] of COMMANDS.entries()) {
      const title = `${name}, by ${command.join(' ')}`;
      const skip = (only && !title.includes(only) && 'not the one that is wanted') || (needs && spawnSync(needs, ['--version']).error && `there is no ${needs}`);
      it(title, { skip }, async (t) => {
        const cwd = path.join(dir, String(i), folder);
        fs.cpSync(path.join(FIXTURES, 'rust', 'frameworks'), path.join(dir, String(i)), { recursive: true });
        await check(t, origin, { command, cwd, url: '/checkout', file: 'src/main.rs', env, reloads });
      });
    }
  }
});
