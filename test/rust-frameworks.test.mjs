/**
 * Rust apps on the frameworks that people use, started as they do while they
 * develop. That takes cargo, and minutes to build them for the first time, so
 * NETBRIDGE_TEST_FRAMEWORKS has to have `rust` in it. The ones that reload need
 * cargo-watch (`cargo install cargo-watch`).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { check } from './framework.mjs';
import { FIXTURES, ROOT, runCli, startOrigin, waitFor } from './helpers.mjs';

const wanted = process.env.NETBRIDGE_TEST_FRAMEWORKS?.split(/[ ,]+/) ?? [];
const only = process.env.NETBRIDGE_TEST_ONLY; // a pattern, such as `Axum, by cargo run`
/** For what has a build in it: run.mjs gives everything three minutes. */
const LONG = { timeout: 1_800_000 };
const APPS = [
  { name: 'Axum', folder: 'axum' },
  { name: 'Actix Web', folder: 'actix' },
  { name: 'Rocket', folder: 'rocket' },
];
const COMMANDS = [
  { command: ['cargo', 'run'], reloads: false },
  { command: ['cargo', 'watch', '-x', 'run'], needs: 'cargo-watch' },
];

describe('an app on a Rust framework', { skip: !wanted.includes('rust') && 'NETBRIDGE_TEST_FRAMEWORKS has no rust in it', ...LONG }, () => {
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

  /** The first builds of all of its crates take longer than the app may take to start. */
  async function build(cwd) {
    const command = ['cargo', 'build', '--locked'];
    const child = spawn(command[0], command.slice(1), { cwd, env: { ...process.env, ...env }, stdio: 'inherit' });
    assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0);
    const nb = await runCli({ command, cwd, env });
    try {
      await waitFor(() => nb.child.exitCode !== null, { timeoutMs: 900_000, label: `the end of the build\n${nb.output}` });
      assert.equal(nb.child.exitCode, 0, nb.output);
    } finally {
      await nb.stop();
    }
  }

  for (const { name, folder } of APPS) {
    const why = ({ command, needs }) =>
      (only && !new RegExp(only).test(`${name}, by ${command.join(' ')}`) && 'not the one that is wanted') || (needs && spawnSync(needs, ['--version']).error && `there is no ${needs}`);
    const cwd = path.join(dir, folder);
    describe(name, { skip: COMMANDS.every(why) && 'nothing to do here', ...LONG }, () => {
      before(async () => {
        fs.cpSync(path.join(FIXTURES, 'rust', 'frameworks'), dir, { recursive: true });
        await build(cwd);
      }, LONG);
      for (const one of COMMANDS) {
        const { command, reloads } = one;
        it(`by ${command.join(' ')}`, { skip: why(one) }, (t) => check(t, origin, { command, cwd, url: '/checkout', file: 'src/main.rs', env, reloads }));
      }
    });
  }
});
