/**
 * Puts the agent for Rust into dist: its source, which the user's own rustc
 * compiles, and the file that cargo calls. That one has a hash of all this in
 * its name. Cargo keeps what `rustc -vV` said by the path of the file, so with
 * the same path a newer netbridge would go on with the crates of the last one.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const from = path.join('agents', 'rust');
const to = path.join('dist', 'agents', 'rust');
const folders = ['agent', ...fs.readdirSync(path.join(from, 'patches')).map((name) => path.join('patches', name))];
const sources = ['rustc.sh', ...folders.flatMap((folder) => fs.readdirSync(path.join(from, folder)).map((name) => path.join(folder, name)))].sort();

const hash = crypto.createHash('sha256');
for (const file of [...sources.map((name) => path.join(from, name)), path.join('dist', 'rust-patches.js'), path.join('dist', 'rustc.js')]) {
  hash.update(fs.readFileSync(file));
}

fs.rmSync(to, { recursive: true, force: true });
for (const folder of folders) fs.cpSync(path.join(from, folder), path.join(to, folder), { recursive: true });
const wrapper = path.join(to, `rustc-${hash.digest('hex').slice(0, 12)}.sh`);
fs.copyFileSync(path.join(from, 'rustc.sh'), wrapper);
fs.chmodSync(wrapper, 0o755);
