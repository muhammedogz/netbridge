<?php
/** What each client gets if a mock rule applies. */
$origin = getenv('ORIGIN');
$real = "$origin/echo";

function by_curl(string $url, ?float $timeout = null): string
{
    $ch = curl_init($url);
    curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_POSTFIELDS => 'sent', CURLOPT_HTTPHEADER => ['Content-Type: text/plain'], CURLOPT_TIMEOUT_MS => (int) (1000 * $timeout)]);
    $mocked = 'none';
    curl_setopt($ch, CURLOPT_HEADERFUNCTION, static function ($ch, $line) use (&$mocked) {
        $mocked = stripos($line, 'x-mock:') === 0 ? trim(substr($line, 7)) : $mocked;
        return strlen($line);
    });
    $body = curl_exec($ch);
    $url === curl_getinfo($ch, CURLINFO_EFFECTIVE_URL) && $url === curl_getinfo($ch)['url'] || print("the url is another one\n");
    if ($body === false) {
        return curl_errno($ch) . ' ' . (curl_errno($ch) === 28 ? 'too late' : curl_error($ch));
    }
    $result = curl_getinfo($ch, CURLINFO_RESPONSE_CODE) . " $mocked $body";
    // The handle is as it was: this one has no rule.
    curl_setopt($ch, CURLOPT_URL, getenv('ORIGIN') . '/json?by=curl&is=next');
    curl_setopt($ch, CURLOPT_HTTPGET, true);
    return curl_exec($ch) === '{"route":"json","ok":true}' ? $result : 'the next one is wrong';
}

function by_multi(string $url, ?float $timeout = null): string
{
    $multi = curl_multi_init();
    $ch = curl_init($url);
    curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_HEADER => true, CURLOPT_POSTFIELDS => 'sent', CURLOPT_HTTPHEADER => ['Content-Type: text/plain'], CURLOPT_TIMEOUT_MS => (int) (1000 * $timeout)]);
    curl_multi_add_handle($multi, $ch);
    do {
        curl_multi_exec($multi, $running);
        curl_multi_select($multi, 0.1);
    } while ($running);
    $info = curl_multi_info_read($multi);
    $text = (string) curl_multi_getcontent($ch);
    curl_multi_remove_handle($multi, $ch);
    if ($info['result'] !== 0) {
        return $info['result'] . ' ' . ($info['result'] === 28 ? 'too late' : curl_error($ch));
    }
    [$head, $body] = explode("\r\n\r\n", $text, 2);
    return curl_getinfo($ch, CURLINFO_RESPONSE_CODE) . ' ' . (preg_match('/^x-mock: (.*?)\r?$/mi', $head, $parts) ? $parts[1] : 'none') . " $body";
}

function by_contents(string $url, ?float $timeout = null): string
{
    get_defined_vars(); // has PHP put $http_response_header there, which 8.5 warns of if it is in the code
    $options = ['method' => 'POST', 'content' => 'sent', 'header' => 'Content-Type: text/plain', 'ignore_errors' => true];
    $body = @file_get_contents($url, false, stream_context_create(['http' => $options + ($timeout === null ? [] : ['timeout' => $timeout])]));
    if ($body === false) {
        $text = error_get_last()['message'];
        return str_contains($text, 'refused') ? 'refused' : 'too late';
    }
    $headers = function_exists('http_get_last_response_headers') ? http_get_last_response_headers() : get_defined_vars()['http_response_header'];
    $mocked = array_values(preg_grep('/^x-mock:/i', $headers));
    return explode(' ', $headers[0])[1] . ' ' . ($mocked ? trim(substr($mocked[0], 7)) : 'none') . " $body";
}

foreach (['by_curl', 'by_multi', 'by_contents'] as $by) {
    foreach (['answer' => "$real?answer", 'nowhere' => 'https://nowhere.test/x?', 'refuse' => "$real?refuse", 'late' => "$real?a=late", 'too-late' => "$real?a=late", 'real' => "$real?"] as $is => $url) {
        echo "$by $is ", $by("$url&by=$by&is=$is", $is === 'too-late' ? 0.2 : null), "\n";
    }
}
