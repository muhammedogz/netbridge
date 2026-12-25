/** Opens a page in the browser. Nothing depends on it, so nothing is said if that doesn't work. */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';

export function openInBrowser(url: string): void {
  const given = process.env.BROWSER;
  const onWsl = process.platform === 'linux' && /microsoft/i.test(os.release());
  const [command, ...args] =
    given && given !== 'none' ? [given]
    : process.platform === 'darwin' ? ['open']
    : process.platform === 'win32' || onWsl ? ['cmd.exe', '/c', 'start']
    : ['xdg-open'];
  if (given === 'none') return;
  // cmd.exe complains of a folder that Windows has no letter for.
  const cwd = onWsl && fs.existsSync('/mnt/c') ? '/mnt/c' : undefined;
  const child = spawn(command, [...args, url], { stdio: 'ignore', detached: process.platform !== 'win32', cwd });
  child.on('error', () => {});
  child.unref();
}
