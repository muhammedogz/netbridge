import * as fs from 'fs';
import * as tty from 'tty';

/** What a terminal acts on instead of showing it. A url that we print can have some, and need not be the app's own. */
const CONTROLS = /[^\P{Cc}\n\t]/gu;

/**
 * Print a line on stderr for the person who runs netbridge. A pipe is written
 * to directly: opening process.stderr would make it non-blocking, and that
 * for the command as well, which shares it and may not expect that.
 */
export function say(line: string): void {
  const text = line.replace(CONTROLS, '');
  if (tty.isatty(2)) {
    console.error(text);
    return;
  }
  try {
    fs.writeSync(2, `${text}\n`);
  } catch {
    /* nobody is reading it */
  }
}
