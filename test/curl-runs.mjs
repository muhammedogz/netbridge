/** What the tests of `curl` in scripts and of libcurl in programs share. */
import { spawn, spawnSync } from 'child_process';
import { createRequire } from 'module';
import path from 'path';
import { ROOT, runCli, settled, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { curlAgent } = require('../dist/curl.js');
const { findCurl } = require('../dist/front.js');

// What is compiled for the tests stays out of the cache of the user.
process.env.XDG_CACHE_HOME = path.join(ROOT, 'node_modules', '.cache');

/** The curl of this machine, if the agent can be loaded into it. */
export const curl = findCurl(process.env.PATH ?? '');
export const library = curl && curlAgent(curl, process.env);
/** The machines of CI have all that it takes. */
export const isWanted = process.env.NETBRIDGE_TEST_CURL === '1';
export const skip = !library && !isWanted && 'no curl here that the agent can be loaded into, or no C compiler';

/** The libcurl that this curl has. */
export function libcurlOf(program) {
  const { stdout } = spawnSync('ldd', [program], { encoding: 'utf8' });
  return /=> (\/\S*\/libcurl[\w.-]*\.so\S*)/.exec(stdout)?.[1];
}

/** Run a command to its end, without netbridge. */
export async function alone([file, ...args], { env, cwd = ROOT } = {}) {
  const startedAt = Date.now();
  const child = spawn(file, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const run = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (run[name] += text));
  const [code, signal] = await new Promise((resolve) => child.on('close', (...how) => resolve(how)));
  return { ...run, ended: signal ?? `exit code ${code}`, ms: Date.now() - startedAt };
}

/** The same under netbridge, with the calls it has in the end. */
export async function under(command, { env, cwd = ROOT, options = [], timeoutMs = 60_000 } = {}) {
  const nb = await runCli({ args: ['--keep-open', ...options], command, env, cwd });
  try {
    const { printed } = nb;
    const end = /\n?\[netbridge\] the command ended \((.*?)\)[\s\S]*$/;
    await waitFor(() => end.test(printed.stderr), { timeoutMs, label: `the end of the command\n${nb.output}` });
    const calls = await nb.waitForRequests((list) => list.every(settled), 'settled calls');
    const stderr = printed.stderr.replace(end, '').replace(/^\s*netbridge v.*\n\n(?: +mocks: .*\n\n)?/m, '');
    return { stdout: printed.stdout, stderr, ended: end.exec(printed.stderr)[1], calls };
  } finally {
    await nb.stop();
  }
}

/** A call in one line. */
export function told({ method, url, reqBody, status, resBody, cancelled, error }) {
  const answer = resBody?.replace(/^(x+|b+)$/, (all) => all[0]);
  return [method, new URL(url).pathname, reqBody, '>', status, answer, cancelled && 'cancelled', error].filter(Boolean).join(' ');
}

export const caseOf = (call) => new URL(call.url).searchParams.get('case');

/** Compare the calls of each case with those that are wanted, in any order. */
export function differences(calls, wanted) {
  const missing = [];
  const others = calls.map((call) => `${caseOf(call)}: ${told(call)}`);
  for (const [name, list] of Object.entries(wanted)) {
    for (const one of list) {
      const i = others.findIndex((text) => text.startsWith(`${name}: `) && (one instanceof RegExp ? one.test(text.slice(name.length + 2)) : text === `${name}: ${one}`));
      if (i >= 0) others.splice(i, 1);
      else missing.push(`${name}: ${one}`);
    }
  }
  return { missing, others };
}
