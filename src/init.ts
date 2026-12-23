/**
 * `netbridge init` — detects the project's package manager and dev command,
 * then adds a "dev:netbridge" script to package.json.
 */
import * as fs from 'fs';
import * as path from 'path';

type PackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm';

interface Detection {
  packageManager: PackageManager;
  framework: string;
  devCommand: string | null;
}

/** The command that runs package.json script `name` with `packageManager`. */
export function runScriptCommand(packageManager: PackageManager, name: string): string {
  if (packageManager === 'yarn') return `yarn ${name}`;
  if (packageManager === 'bun') return `bun run ${name}`;
  return `${packageManager} run ${name}`;
}

const LOCKFILES: [string, PackageManager][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
  ['package-lock.json', 'npm'],
];

function readPackage(dir: string): any {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) ?? {};
  } catch {
    return {}; // none, or a malformed one: keep the defaults
  }
}

/** From the nearest lockfile or `packageManager` field; a workspace has them at its root. */
export function detectPackageManager(cwd: string): PackageManager {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const declared = /^(pnpm|yarn|bun|npm)@/.exec(String(readPackage(dir).packageManager ?? ''));
    if (declared) return declared[1] as PackageManager;
    const lock = LOCKFILES.find(([file]) => fs.existsSync(path.join(dir, file)));
    if (lock) return lock[1];
    if (dir === path.dirname(dir)) return 'npm';
  }
}

export function detectProject(cwd: string): Detection {
  const packageManager = detectPackageManager(cwd);
  const pkg = readPackage(cwd);
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };

  let framework = 'node';
  if (deps.next) framework = 'next';
  else if (deps.nuxt) framework = 'nuxt';
  else if (deps['@remix-run/node'] || deps['@react-router/node']) framework = 'remix';
  else if (deps.astro) framework = 'astro';
  else if (deps.express) framework = 'express';
  else if (deps.fastify) framework = 'fastify';

  return { packageManager, framework, devCommand: pkg.scripts?.dev ? runScriptCommand(packageManager, 'dev') : null };
}

/**
 * package.json with a script added after `dev`, everything else left as it
 * is written. Falls back to rewriting the file in its own indentation.
 */
function addScript(raw: string, pkg: any, name: string, command: string): string {
  const wanted = { ...pkg, scripts: { ...pkg.scripts, [name]: command } };
  const scripts = /"scripts"\s*:\s*\{/.exec(raw);
  if (scripts) {
    const from = scripts.index + scripts[0].length;
    const dev = /(\s*)"dev"\s*:\s*"(?:\\.|[^"\\])*"/.exec(raw.slice(from));
    if (dev) {
      const at = from + dev.index + dev[0].length;
      const edited = `${raw.slice(0, at)},${dev[1]}${JSON.stringify(name)}: ${JSON.stringify(command)}${raw.slice(at)}`;
      try {
        // The first "scripts" or "dev" in the text could be another one.
        if (JSON.parse(edited).scripts[name] === command) return edited;
      } catch {
        /* rewrite it instead */
      }
    }
  }
  const indent = /^([ \t]+)"/m.exec(raw)?.[1] ?? '  ';
  return JSON.stringify(wanted, null, indent) + (raw.endsWith('\n') ? '\n' : '');
}

export function runInit(cwd: string): number {
  const pkgPath = path.join(cwd, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    console.error('[netbridge] no package.json found in', cwd);
    return 1;
  }

  let raw = '';
  let pkg: any = {};
  try {
    raw = fs.readFileSync(pkgPath, 'utf8');
    pkg = JSON.parse(raw);
  } catch (err) {
    console.error('[netbridge] package.json is not valid JSON —', (err as Error).message);
    return 1;
  }

  const { devCommand, framework, packageManager } = detectProject(cwd);
  if (!devCommand) {
    console.error(
      '[netbridge] no "dev" script found in package.json — add one, or run directly:\n' +
        '  npx netbridge -- <your dev command>'
    );
    return 1;
  }

  if (pkg.scripts['dev:netbridge']) {
    console.log('[netbridge] "dev:netbridge" script already exists — nothing to do.');
    return 0;
  }

  const command = `netbridge -- ${devCommand}`;
  fs.writeFileSync(pkgPath, addScript(raw, pkg, 'dev:netbridge', command));

  console.log(`[netbridge] detected: ${framework} project using ${packageManager}`);
  console.log(`[netbridge] added script  "dev:netbridge": "${command}"`);
  if (!pkg.dependencies?.netbridge && !pkg.devDependencies?.netbridge) {
    const add = packageManager === 'npm' ? 'npm install' : `${packageManager} add`;
    console.log(`[netbridge] install it:   ${add} -D netbridge`);
  }
  console.log(`[netbridge] run it with:  ${packageManager} run dev:netbridge`);
  return 0;
}
