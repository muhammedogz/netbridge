/**
 * Apps on PHP's frameworks, started the way their guides say. NETBRIDGE_TEST_PHP_APPS
 * names a folder with an empty app of each, which gets the files of ours that
 * are in fixtures/frameworks/php. One that isn't there is left out:
 *
 *   composer create-project laravel/laravel laravel
 *   composer create-project symfony/skeleton symfony && composer require -d symfony symfony/http-client
 *   composer install -d slim (with its composer.json)
 *
 * NETBRIDGE_TEST_PHP names a PHP. `symfony serve` isn't among them: without php-fpm
 * it leaves its servers behind after a Ctrl+C, also by itself.
 * Windows has no signal like the one that ends them here.
 */
import { after, before, describe, it } from 'node:test';
import fs from 'fs';
import path from 'path';
import { check } from './framework.mjs';
import { FIXTURES, startOrigin } from './helpers.mjs';

const php = process.env.NETBRIDGE_TEST_PHP ?? 'php';
const folder = process.env.NETBRIDGE_TEST_PHP_APPS;
const server = (...args) => [php, '-S', '127.0.0.1:PORT', ...args];
const checkout = 'src/Controller/Checkout.php';

const APPS = [
  { name: 'Laravel', folder: 'laravel', command: [php, 'artisan', 'serve', '--port=PORT'], file: 'routes/web.php' },
  { name: 'Symfony', folder: 'symfony', command: server('-t', 'public'), file: checkout },
  { name: 'Symfony, the native client', folder: 'symfony', command: server('-t', 'public'), url: '/native', file: 'src/Controller/Native.php' },
  { name: 'Symfony, with a front controller', folder: 'symfony', command: server('-t', 'public', 'public/index.php'), file: checkout },
  { name: 'WordPress', folder: 'wordpress', command: server(), file: 'wp-content/mu-plugins/checkout.php' },
  { name: 'Slim', folder: 'slim', command: server('-t', 'public'), file: 'public/index.php' },
];

describe('an app on a framework for PHP', { skip: !folder ? 'not installed' : process.platform === 'win32' && 'not on Windows' }, () => {
  let origin;
  before(async () => {
    origin = await startOrigin();
  });
  after(() => origin?.close());

  for (const { name, folder: which, command, url = '/checkout', file } of APPS) {
    const cwd = path.join(folder ?? '', which);
    const isMissing = !command || !fs.existsSync(path.join(cwd, which === 'wordpress' ? 'wp-content/db.php' : 'vendor'));
    it(name, { skip: isMissing && 'not installed' }, async (t) => {
      fs.cpSync(path.join(FIXTURES, 'frameworks', 'php', which), cwd, { recursive: true });
      // `artisan serve` keeps most variables to itself.
      const settings = path.join(cwd, '.env');
      if (which === 'laravel') fs.writeFileSync(settings, `${fs.readFileSync(settings, 'utf8').replace(/^ORIGIN=.*\n/gm, '').trimEnd()}\nORIGIN=${origin.url}\n`);
      await check(t, origin, { command, cwd, url, file });
    });
  }
});
