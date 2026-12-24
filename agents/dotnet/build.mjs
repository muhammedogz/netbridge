/**
 * Builds the agent for .NET into dist/agents/dotnet, as part of `pnpm build`.
 * On a machine without the .NET SDK everything else still works, so there it
 * is only left out. In CI, where releases are made, that is an error.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', '..', 'dist', 'agents', 'dotnet');

/** No servers of the SDK stay behind: they would keep files open. */
const OPTIONS = ['-c', 'Release', '-v', 'q', '-nr:false', '-p:UseSharedCompilation=false'];
const env = { ...process.env, DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true' };

/** Resolves with what `dotnet` printed, or undefined if there is none. */
function dotnet(...args) {
  const child = spawn('dotnet', args, { cwd: here, env, stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', (text) => (output += text));
  return new Promise((resolve, reject) => {
    child.on('error', () => resolve(undefined));
    child.on('close', (code) => (code === 0 ? resolve(output) : reject(new Error(`dotnet ${args.join(' ')}\n${output}`))));
  });
}

// Without an SDK `dotnet --version` fails, or there is no such program.
const version = await dotnet('--version').catch(() => undefined);
if (version === undefined) {
  if (process.env.CI) throw new Error('the agent for .NET can only be built with the .NET SDK');
  console.log('There is no .NET SDK here, so this build of netbridge leaves out apps on .NET.');
} else {
  fs.mkdirSync(dist, { recursive: true });
  await Promise.all(['hook', 'agent'].map(async (name) => {
    await dotnet('build', name, '-o', path.join(name, 'bin'), ...OPTIONS);
    const file = `netbridge-${name}.dll`;
    fs.copyFileSync(path.join(here, name, 'bin', file), path.join(dist, file));
  }));
}
