#!/usr/bin/env php
<?php
declare(strict_types=1);

/**
 * Calls in many ways, one function for each. What it prints is compared with
 * what it prints without netbridge, so it says all that an app can see. The
 * name of the case is in each url.
 */

namespace Shop;

use function curl_exec as run;

\error_reporting(E_ALL);
\ini_set('display_errors', '1');
$origin = \getenv('ORIGIN');
$refused = 'http://127.0.0.1:1';

/** Text without what is different each time. */
function same(mixed $value): string
{
    $text = \is_string($value) ? $value : (string) \json_encode($value, JSON_UNESCAPED_SLASHES | JSON_PARTIAL_OUTPUT_ON_ERROR);
    return (string) \preg_replace(['/(?:Date|Keep-Alive): [^"\\\\\r\n]*/', '/after \d+ ms/', '/\d+ (?:milliseconds|out of)/', '/(b{20})b+/', '/"[a-z_]*time[a-z_]*":[\d.e-]+/', '/"(?:local_port|speed_download|speed_upload|local_ip|posttransfer)[^,]*,/'], ['-', '-', '-', '$1', '-', ''], $text);
}

function handle(string $url, array $options = []): \CurlHandle
{
    $ch = curl_init($url);
    curl_setopt_array($ch, $options + [CURLOPT_RETURNTRANSFER => true]);
    return $ch;
}

final class Client
{
    public string $seen = '';
    private array $lines = [];

    public function write(\CurlHandle $ch, string $data): int
    {
        $this->seen .= $data;
        return \strlen($data);
    }

    public function header(\CurlHandle $ch, string $line): int
    {
        $this->lines[] = \trim($line);
        return \strlen($line);
    }

    public function get(string $url): array
    {
        $ch = curl_init();
        curl_setopt($ch, CURLOPT_URL, $url);
        curl_setopt($ch, CURLOPT_WRITEFUNCTION, [$this, 'write']);
        curl_setopt($ch, CURLOPT_HEADERFUNCTION, \Closure::fromCallable([$this, 'header']));
        return [curl_exec($ch), $this->seen, $this->lines];
    }
}

$cases = [
    'plain' => static fn (\Closure $url) => curl_exec(handle($url('/json'))),
    'to_the_output' => static function (\Closure $url) {
        $ch = \curl_init($url('/json'));
        \ob_start();
        $result = \curl_exec($ch);
        return [$result, \ob_get_clean()];
    },
    'with_headers' => static fn (\Closure $url) => curl_exec(handle($url('/json'), [CURLOPT_HEADER => true])),
    'headers_to_the_output' => static function (\Closure $url) {
        $ch = curl_init($url('/json'));
        curl_setopt($ch, CURLOPT_HEADER, true);
        \ob_start();
        return [curl_exec($ch), \ob_get_clean()];
    },
    'by_an_alias' => static fn (\Closure $url) => run(handle($url('/json'))),
    'post' => static fn (\Closure $url) => curl_exec(handle($url('/echo'), [CURLOPT_POSTFIELDS => 'ü', CURLOPT_HTTPHEADER => ['X-Shop: 1', 'Content-Type: text/plain']])),
    'put' => static fn (\Closure $url) => curl_exec(handle($url('/echo'), [CURLOPT_CUSTOMREQUEST => 'PUT', CURLOPT_POSTFIELDS => '{"a":1}'])),
    'form' => static fn (\Closure $url) => \preg_replace('/-{10,}\w+/', '-', curl_exec(handle($url('/echo'), [CURLOPT_POST => true, CURLOPT_POSTFIELDS => ['a' => 'ü', 'file' => new \CURLFile(__DIR__ . '/upload.txt', 'text/plain', 'u.txt')]]))),
    'upload' => static function (\Closure $url) {
        $file = \fopen(__DIR__ . '/upload.txt', 'r');
        return curl_exec(handle($url('/echo'), [CURLOPT_UPLOAD => true, CURLOPT_INFILE => $file, CURLOPT_INFILESIZE => \filesize(__DIR__ . '/upload.txt')]));
    },
    'upload_by_function' => static function (\Closure $url) {
        $parts = ['one ', 'two'];
        return curl_exec(handle($url('/echo'), [CURLOPT_UPLOAD => true, CURLOPT_READFUNCTION => static function ($ch, $file, int $size) use (&$parts) {
            return \array_shift($parts) ?? '';
        }]));
    },
    'head' => static fn (\Closure $url) => curl_exec(handle($url('/json'), [CURLOPT_NOBODY => true])),
    'gzip' => static fn (\Closure $url) => curl_exec(handle($url('/gzip'), [CURLOPT_ENCODING => ''])),
    'gzip_as_it_is' => static fn (\Closure $url) => \bin2hex(\substr(curl_exec(handle($url('/gzip'))), 0, 2)),
    'big' => static fn (\Closure $url) => \strlen(curl_exec(handle($url('/big', 'kb=300')))),
    'to_a_file' => static function (\Closure $url) {
        $file = \tmpfile();
        \fwrite($file, 'before ');
        $ch = curl_init($url('/json'));
        curl_setopt($ch, CURLOPT_FILE, $file);
        $result = curl_exec($ch);
        \rewind($file);
        return [$result, \stream_get_contents($file)];
    },
    'functions_of_a_class' => static fn (\Closure $url) => (new Client())->get($url('/json')),
    'redirect' => static fn (\Closure $url) => curl_exec(handle($url('/moved'), [CURLOPT_FOLLOWLOCATION => true])),
    'not_found' => static function (\Closure $url) {
        $ch = handle($url('/nowhere'));
        return [curl_exec($ch), curl_getinfo($ch, CURLINFO_RESPONSE_CODE), curl_getinfo($ch, CURLINFO_HEADER_OUT), curl_getinfo($ch)];
    },
    'header_out' => static function (\Closure $url) {
        $ch = handle($url('/json'), [CURLINFO_HEADER_OUT => true]);
        curl_exec($ch);
        return [curl_getinfo($ch, CURLINFO_HEADER_OUT), curl_getinfo($ch)['request_header']];
    },
    'refused' => static function (\Closure $url) use ($refused) {
        $ch = handle("$refused/?case=refused");
        return [curl_exec($ch), curl_errno($ch), curl_error($ch)];
    },
    'closed' => static function (\Closure $url) {
        $ch = handle($url('/boom'));
        return [curl_exec($ch), curl_errno($ch), curl_error($ch)];
    },
    'too_slow' => static function (\Closure $url) {
        $ch = handle($url('/slow'), [CURLOPT_TIMEOUT_MS => 250]);
        return [curl_exec($ch), curl_errno($ch)];
    },
    'given_up' => static function (\Closure $url) {
        $ch = handle($url('/json'), [CURLOPT_WRITEFUNCTION => static fn ($ch, $data) => 0]);
        return [curl_exec($ch), curl_errno($ch), curl_error($ch)];
    },
    'a_bug_in_a_function' => static function (\Closure $url) {
        try {
            return curl_exec(handle($url('/json'), [CURLOPT_HEADERFUNCTION => static fn ($ch, $line) => throw new \LogicException('a bug of the app')]));
        } catch (\LogicException $error) {
            return [$error->getMessage(), $error->getLine()];
        }
    },
    'used_twice' => static function (\Closure $url) {
        $ch = handle($url('/json'));
        $one = curl_exec($ch);
        curl_setopt($ch, CURLOPT_URL, $url('/echo'));
        curl_setopt($ch, CURLOPT_POSTFIELDS, 'two');
        return [$one, curl_exec($ch)];
    },
    'copied_and_reset' => static function (\Closure $url) {
        $client = new Client();
        $ch = handle($url('/json'), [CURLOPT_HEADERFUNCTION => [$client, 'header'], CURLOPT_WRITEFUNCTION => [$client, 'write']]);
        curl_exec($ch);
        $copy = curl_copy_handle($ch);
        $result = [curl_exec($copy), $client];
        curl_reset($copy);
        curl_setopt($copy, CURLOPT_URL, $url('/terse'));
        curl_setopt($copy, CURLOPT_RETURNTRANSFER, true);
        return [...$result, curl_exec($copy), $client->seen];
    },
    'named' => static function (\Closure $url) {
        $ch = curl_init(url: $url('/json'));
        curl_setopt(value: true, handle: $ch, option: CURLOPT_RETURNTRANSFER);
        return curl_exec(handle: $ch);
    },
    'wrong' => static function (\Closure $url) {
        $ch = curl_init();
        $out = [];
        foreach ([static fn () => curl_setopt($ch, -5, 1), static fn () => curl_exec('ch'), static fn () => curl_exec(), static fn () => file_get_contents([])] as $wrong) {
            try {
                $out[] = $wrong();
            } catch (\Throwable $error) {
                $out[] = [$error::class, $error->getMessage(), $error->getLine()];
            }
        }
        return $out;
    },
    'multi' => static function (\Closure $url) {
        $multi = curl_multi_init();
        $all = [handle($url('/slow-ish')), handle($url('/json')), handle($url('/boom'))];
        foreach ($all as $ch) {
            curl_multi_add_handle($multi, $ch);
        }
        do {
            $status = curl_multi_exec($multi, $running);
            curl_multi_select($multi, 0.1);
        } while ($running && $status === CURLM_OK);
        $ended = [];
        while ($info = curl_multi_info_read($multi, $left)) {
            $ended[] = [\array_search($info['handle'], $all, true), $info['result']];
        }
        \sort($ended);
        $bodies = \array_map(static fn ($ch) => curl_multi_getcontent($ch), $all);
        foreach ($all as $ch) {
            curl_multi_remove_handle($multi, $ch);
        }
        return [$ended, $bodies, $left];
    },
    'multi_without_asking' => static function (\Closure $url) {
        $multi = curl_multi_init();
        curl_multi_add_handle($multi, $ch = handle($url('/json')));
        do {
            curl_multi_exec($multi, $running);
            curl_multi_select($multi, 0.1);
        } while ($running);
        $body = curl_multi_getcontent($ch);
        curl_multi_remove_handle($multi, $ch);
        return $body;
    },
    'contents' => static function (\Closure $url) {
        $body = file_get_contents($url('/json'));
        return [$body, $http_response_header ?? \http_get_last_response_headers()];
    },
    'contents_post' => static fn (\Closure $url) => file_get_contents($url('/echo'), false, \stream_context_create(['http' => ['method' => 'POST', 'header' => "Content-Type: text/plain\r\nX-Shop: 1", 'content' => 'ü']])),
    'contents_not_found' => static fn (\Closure $url) => [file_get_contents($url('/nowhere')), \error_get_last()['message'] ?? null],
    'contents_ignore_errors' => static fn (\Closure $url) => \file_get_contents($url('/nowhere'), context: \stream_context_create(['http' => ['ignore_errors' => true]])),
    'contents_redirect' => static fn (\Closure $url) => file_get_contents($url('/moved')),
    'contents_refused' => static fn (\Closure $url) => @file_get_contents("$refused/?case=contents_refused"),
    'contents_of_a_file' => static fn () => [file_get_contents(__DIR__ . '/upload.txt'), \array_keys(\get_defined_vars())],
    'opened' => static function (\Closure $url) {
        $stream = fopen($url('/json'), 'r');
        $out = '';
        while (!\feof($stream)) {
            $out .= fread($stream, 8);
        }
        $about = \stream_get_meta_data($stream);
        if (\PHP_OS_FAMILY === 'Windows') {
            // There it is true if the connection ends just between the last fread() and feof(), also without netbridge.
            unset($about['timed_out']);
        }
        fclose($stream);
        return [$out, $about];
    },
    'opened_and_closed' => static function (\Closure $url) {
        $stream = fopen($url('/slow'), 'r');
        $line = fread($stream, 1);
        return [$line, fclose($stream)];
    },
    'lines' => static fn (\Closure $url) => file($url('/json')),
    'copied' => static function (\Closure $url) {
        $name = \tempnam(\sys_get_temp_dir(), 'nb');
        $result = [copy($url('/json'), $name), file_get_contents($name)];
        \unlink($name);
        return $result;
    },
    'read' => static function (\Closure $url) {
        \ob_start();
        return [readfile($url('/json')), \ob_get_clean()];
    },
    'only_headers' => static fn (\Closure $url) => get_headers($url('/json')),
];

$only = \array_slice($argv, 1);
foreach ($cases as $name => $case) {
    if ($only && !\in_array($name, $only, true)) {
        continue;
    }
    $result = $case(static fn (string $path, string $query = '') => "$origin$path?case=$name" . ($query === '' ? '' : "&$query"));
    echo $name, ' ', same($result), "\n";
}
