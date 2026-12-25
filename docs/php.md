# PHP

```bash
npx netbridge php artisan serve
npx netbridge composer run dev
npx netbridge symfony serve
npx netbridge php -S localhost:8000 -t public
npx netbridge --keep-open php import.php
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

This works from PHP 8.0 on, and you don't install or require anything in your project. A call shows up with its headers, bodies and the lines of your code it came from, as on Node. Mock rules apply too.

netbridge captures calls made with:

- the curl extension, `curl_multi_exec()` and HTTP/2 included, which also covers Guzzle, Symfony's HttpClient, Laravel's `Http` and WordPress
- `file_get_contents()`, `fopen()`, `file()`, `readfile()`, `copy()` and `get_headers()` with an `http://` or `https://` URL, which covers the same clients on a PHP without curl

It groups the calls of a server under the request they were made for, under `php -S` as well as php-fpm.

## With your framework

| Framework | Command |
| --- | --- |
| Laravel | `npx netbridge php artisan serve` |
| Laravel with its queue, logs and Vite | `npx netbridge composer run dev` |
| Symfony | `npx netbridge symfony serve` |
| Symfony without its CLI | `npx netbridge php -S localhost:8000 -t public` |
| Slim | `npx netbridge php -S localhost:8000 -t public` |
| WordPress | `npx netbridge php -S localhost:8000` |

- A change to your code is there with the next request, as ever.
- Laravel: calls in an `Http::pool()` have the line of the pool.
- Symfony: with `NativeHttpClient` a call has the line that first reads its response, since it isn't sent before that.
- `symfony serve` uses php-fpm if you have it. If not, it leaves its PHP servers running after Ctrl+C, with netbridge or without.

## Where netbridge doesn't start PHP

netbridge sees the PHP that its command starts. Herd, Valet, Apache and a php-fpm that runs as a service were started before, and Sail and other containers have a PHP of their own, so their calls don't show up. Run the app with one of the commands above while you want to see its calls.

A few things don't work, or work differently:

- netbridge gets into PHP through `PHP_INI_SCAN_DIR` and `auto_prepend_file`. `php -n`, `-d auto_prepend_file=…` and a `.user.ini` with that setting keep it out. An `auto_prepend_file` in your `php.ini` still runs.
- When npm or another tool on Node sets `PHP_INI_SCAN_DIR` for your app, netbridge adds its folder to the new value. In a Makefile or a shell file it can't. Write `PHP_INI_SCAN_DIR="$PHP_INI_SCAN_DIR:conf"` there.
- If your `php.ini` has an `open_basedir`, netbridge says so and stays out, unless its own folder is in there. If the settings of a php-fpm pool have one, add netbridge's folder to it, or PHP stops with an error.
- PHP needs its tokenizer extension, which most have. On Alpine it is a package of its own.
- Up to PHP 8.3, `php -S localhost:8000 router.php` works if it is netbridge's own command, but not from a script in `package.json` or `composer.json`.
- Calls of `SoapClient`, ReactPHP, Amp and gRPC don't show up. netbridge names such a client above the list once your app uses it. For `SoapClient` that takes a `$client = new SoapClient(…)` or a `return new SoapClient(…)` in your code.
- Calls in a `.phar` or in an `eval()` don't show up, and neither do those through `fsockopen()` and `stream_socket_client()`.
- A function that is called by a name in a string doesn't show up either, such as `call_user_func('curl_exec', $ch)` or `array_map('file_get_contents', $urls)`.
- `opcache.preload` loads its files before netbridge is there, so calls in them don't show up.
- Files that a tool reads in its own way, as php-vcr, Patchwork and dg/bypass-finals do, stay as that tool makes them. Calls in them don't show up.
- If a namespace has a function of its own that is named like one of PHP's, such as `App\copy()`, a call of that isn't captured. One that takes an argument by reference works as long as it is declared or imported in the file that calls it. Declared in another file, it gets a copy of that argument.
- If your `php.ini` turns off functions that netbridge can't do without, such as `ini_get` or `realpath`, netbridge stays out. An `auto_prepend_file` in that `php.ini` may not run then.
- A call over `https://` that a mock rule answers has netbridge's address in place of its own in PHP's warnings and in `stream_get_meta_data()`. This is only so for `file_get_contents()` and the others in that list, not for curl. Over `http://` it is the same for a mocked redirect.
- `$_SERVER['NETBRIDGE_TOKEN']` is empty, so that an error page can't show the token. `getenv()` has it.
- Calls from a queue worker stand on their own, without the request that asked for them.
- `--overlay` doesn't add its bubble to the pages of a PHP server.
- In a stack trace, code that runs inside a call of curl has a few more lines, from files in a folder named `netbridge`. Under php-fpm and on Windows every trace has one more, at its end.
- While netbridge runs, opcache is off for scripts on the command line.
- On Windows a change to a file isn't seen if the file keeps its size and the time it was changed. opcache doesn't see such a change either.
- A delay in a mock rule holds up the other calls of the same `curl_multi_exec()` too.
