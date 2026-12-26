/**
 * What `npm run build:cli` does after tsc: the parts of dist that aren't
 * compiled file by file. `npm run build` also makes the UI.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import { buildSync } from 'esbuild';

const bundle = (options) => buildSync({ bundle: true, logLevel: 'warning', ...options });
bundle({ entryPoints: ['src/preload.ts'], platform: 'node', target: 'node18', outfile: 'dist/preload.js' });
// esbuild has each file copy the modules of Node that it imports, property by
// property. Every process of an app would do that when it starts, for nothing.
const preload = fs.readFileSync('dist/preload.js', 'utf8');
fs.writeFileSync('dist/preload.js', preload.replace(/__toESM\((require\("[\w/:]+"\))\)/g, '$1'));
// What a phone runs, in the bundle that Metro makes of an app.
bundle({ entryPoints: ['src/phone.ts'], minify: true, format: 'iife', target: 'safari11', outfile: 'dist/phone.js' });

/** Programs that stand in the PATH before the real one of that name. */
const FRONTS = { node: 'front.sh', bun: 'front.sh', dart: 'front-dart.sh', curl: 'curl.sh' };
for (const [name, script] of Object.entries(FRONTS)) {
  const to = `dist/bin/${name}/${name}`;
  fs.cpSync(`src/${script}`, to);
  fs.chmodSync(to, 0o755);
}

/** Agents that need more than to be copied have a build of their own. */
const BUILT = fs.readdirSync('agents').filter((name) => fs.existsSync(`agents/${name}/build.mjs`));
fs.cpSync('agents', 'dist/agents', {
  recursive: true,
  filter: (file) => !file.includes('__pycache__') && !BUILT.includes(file.split(/[\\/]/)[1]),
});
for (const name of BUILT) execFileSync(process.execPath, [`agents/${name}/build.mjs`], { stdio: 'inherit' });

fs.chmodSync('dist/cli.js', 0o755);
