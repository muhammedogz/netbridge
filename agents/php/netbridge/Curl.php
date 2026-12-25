<?php
namespace _NetBridge;

/** What we know of a curl handle: what the app has set, as there is no way to ask for that. */
final class CurlState
{
    /** Whether all of it is known. If not, no function of ours takes the place of one that may be the app's. */
    public bool $isKnown = false;
    public array $options = [];
    public string $method = 'GET';
    /** Where the body goes, by the option that was set last. */
    public string $writes = 'stdout';
    public ?Transfer $transfer = null;
    /** What a mock rule has changed, and what the app gets to see for it. */
    public array $back = [];
    public ?string $url = null;
    public ?string $refusal = null;
    /** Whether the headers of the last request are there because of us. */
    public bool $hasHeaderOut = false;
}

/**
 * The curl extension. A handle has the options of a request, and gets the
 * response. It is sent by itself, or by a multi handle that has many of them.
 *
 * What libcurl hands to a function of the app goes through one of ours. It finds
 * that function by itself, not by what we know of the handle, so the app gets
 * everything that it would get without us whatever happens to the handle.
 */
final class Curl
{
    /** Those that would lead a request to somewhere else than its URL, and what has them not do so. */
    private const WAYS = [
        \CURLOPT_PORT => [0, 0], \CURLOPT_UNIX_SOCKET_PATH => [null, null], \CURLOPT_ABSTRACT_UNIX_SOCKET => [null, null], \CURLOPT_PRE_PROXY => ['', ''], \CURLOPT_CONNECT_TO => [[], []],
        \CURLOPT_HTTP_VERSION => [\CURL_HTTP_VERSION_1_1, \CURL_HTTP_VERSION_NONE], \CURLOPT_FOLLOWLOCATION => [false, false],
        \CURLOPT_PROTOCOLS => [\CURLPROTO_HTTP | \CURLPROTO_HTTPS, \CURLPROTO_ALL], self::PROTOCOLS_STR => ['http,https', 'all'],
    ];
    /** Functions that change nothing. */
    private const ONLY_ASK = ['curl_copy_handle', 'curl_getinfo', 'curl_error', 'curl_multi_remove_handle'];
    private const PROTOCOLS_STR = 10318;
    private const DEBUGFUNCTION = 20094;

    /** @var \WeakMap<\CurlHandle, CurlState>|null */
    private static ?\WeakMap $states = null;

    public static function before(string $function, array $args, Pending $pending): ?array
    {
        self::$states ??= new \WeakMap();
        if ($function === 'curl_init') {
            $pending->after = static fn (mixed $handle) => self::made($handle, $args[0] ?? null);
            return null;
        }
        $handle = $args[$function === 'curl_multi_add_handle' || $function === 'curl_multi_remove_handle' ? 1 : 0] ?? null;
        // Swoole has objects of its own for these.
        if (!$handle instanceof \CurlHandle) {
            return null;
        }
        $state = self::$states[$handle] ??= new CurlState();
        try {
            return self::prepare($function, $args, $pending, $handle, $state);
        } catch (\Throwable $error) {
            // Whatever the app has set just now, we have missed it.
            $state->isKnown = false;
            throw $error;
        }
    }

    private static function prepare(string $function, array $args, Pending $pending, \CurlHandle $handle, CurlState $state): ?array
    {
        if (!\in_array($function, self::ONLY_ASK, true) && ($state->transfer?->call->isOver ?? false)) {
            self::settle($handle, $state);
        }
        switch ($function) {
            case 'curl_setopt':
            case 'curl_setopt_array':
                $isKnown = $state->isKnown;
                $state->isKnown = false;
                $pending->after = static function (mixed $isSet) use ($function, $state, $args, $isKnown): ?array {
                    $options = $function === 'curl_setopt' ? [$args[1] => $args[2] ?? null] : $args[1];
                    foreach ($isSet === true ? $options : [] as $option => $value) {
                        self::note($state, $option, $value);
                    }
                    // With many of them it stops at the first that is wrong.
                    $state->isKnown = $isKnown && ($isSet === true || $function === 'curl_setopt');
                    return null;
                };
                break;
            case 'curl_reset':
                $state->transfer?->dropped();
                self::$states[$handle] = $fresh = new CurlState();
                $fresh->isKnown = true;
                break;
            case 'curl_copy_handle':
                $pending->after = static function (mixed $copy) use ($state): ?array {
                    if ($copy instanceof \CurlHandle) {
                        $new = clone $state;
                        $new->transfer = $new->url = $new->refusal = null;
                        self::$states[$copy] = $new;
                        // The original stays as it is: to set an option would take its error away.
                        self::settle($copy, $new);
                    }
                    return null;
                };
                break;
            case 'curl_getinfo':
                $pending->after = static function (mixed $info) use ($state, $args): ?array {
                    if ($state->hasHeaderOut && ($args[1] ?? null) === \CURLINFO_HEADER_OUT) {
                        return [false];
                    }
                    if ($state->hasHeaderOut && \is_array($info)) {
                        unset($info['request_header']);
                    }
                    return [Agent::quiet(static fn () => self::info($state, $info, $args[1] ?? null), $info)];
                };
                break;
            case 'curl_error':
                $pending->after = static fn (mixed $text) => $state->refusal !== null && $text !== '' ? [$state->refusal] : null;
                break;
            case 'curl_exec':
                if (self::begin($handle, $state)) {
                    $pending->after = static function (mixed $result) use ($handle, $state): ?array {
                        self::finish($handle, $state, \curl_errno($handle), \is_string($result) ? $result : null);
                        return null;
                    };
                }
                break;
            case 'curl_multi_add_handle':
                if (!$state->transfer || $state->transfer->call->isOver) {
                    self::begin($handle, $state);
                }
                break;
            case 'curl_multi_remove_handle':
                // It is over before that, unless the app has no more use for it, or doesn't ask how it went.
                if ($state->transfer && !$state->transfer->call->isOver) {
                    self::finish($handle, $state, null, \curl_multi_getcontent($handle));
                }
                break;
        }
        return null;
    }

    /** What curl_multi_info_read() has returned. */
    public static function told(array $message): void
    {
        $handle = $message['handle'] ?? null;
        $state = $handle instanceof \CurlHandle && self::$states ? self::$states[$handle] ?? null : null;
        if ($state?->transfer && !$state->transfer->call->isOver && ($message['msg'] ?? null) === \CURLMSG_DONE) {
            self::finish($handle, $state, $message['result'], $state->writes === 'return' ? \curl_multi_getcontent($handle) : null);
        }
    }

    private static function made(mixed $handle, mixed $url): ?array
    {
        if ($handle instanceof \CurlHandle) {
            $state = self::$states[$handle] = new CurlState();
            $state->isKnown = !Agent::$isWary;
            if ($url !== null) {
                $state->options[\CURLOPT_URL] = (string) $url;
            }
        }
        return null;
    }

    private static function note(CurlState $state, int $option, mixed $value): void
    {
        $state->options[$option] = $value;
        switch ($option) {
            case \CURLOPT_HTTPGET:
                $state->method = $value ? 'GET' : $state->method;
                break;
            case \CURLOPT_POST:
                $state->method = $value ? 'POST' : 'GET';
                break;
            case \CURLOPT_POSTFIELDS:
                $state->method = 'POST';
                break;
            case \CURLOPT_NOBODY:
                $state->method = $value ? 'HEAD' : ($state->method === 'HEAD' ? 'GET' : $state->method);
                break;
            case \CURLOPT_UPLOAD:
            case \CURLOPT_PUT:
                $state->method = $value ? 'PUT' : 'GET';
                break;
            case \CURLOPT_RETURNTRANSFER:
                $state->writes = $value ? 'return' : 'stdout';
                break;
            case \CURLOPT_FILE:
                $state->writes = 'file';
                break;
            case \CURLOPT_WRITEFUNCTION:
                $state->writes = $value === null ? 'unknown' : 'function';
                break;
        }
    }

    private static function begin(\CurlHandle $handle, CurlState $state): bool
    {
        $options = $state->options;
        $state->transfer = $state->url = $state->refusal = null;
        $address = (string) ($options[\CURLOPT_URL] ?? \curl_getinfo($handle, \CURLINFO_EFFECTIVE_URL));
        $url = Call::shown($address);
        if ($url === null || Call::isOwn($url) || !empty($options[\CURLOPT_CONNECT_ONLY])) {
            return false;
        }
        $method = (string) (($options[\CURLOPT_CUSTOMREQUEST] ?? '') ?: $state->method);
        $rule = Mocks::rule($method, $url);
        $limits = \array_filter([(float) ($options[\CURLOPT_TIMEOUT] ?? 0), ($options[\CURLOPT_TIMEOUT_MS] ?? 0) / 1000]);
        // libcurl doesn't look at the time any more once it has the answer, so nobody gives it one.
        $isTooLate = $limits && Mocks::delay($rule) > \min($limits);
        $transfer = $state->transfer = new Transfer(new Call($method, $url, self::headers($options), $rule), $isTooLate ? null : $rule);
        $transfer->hasHeadersInBody = !empty($options[\CURLOPT_HEADER]);
        $transfer->isDecoded = ($options[\CURLOPT_ENCODING] ?? null) !== null;
        self::listen($handle, $state, $transfer);
        $transfer->sends($options, $state->method);
        if ($isTooLate) {
            self::divert($handle, $state, null, $address);
        } elseif ($rule && Mocks::action($rule) !== 'delay') {
            self::divert($handle, $state, $rule, $address);
        }
        return true;
    }

    private static function headers(array $options): array
    {
        $given = $options[\CURLOPT_HTTPHEADER] ?? [];
        $pairs = Call::pairs(\is_array($given) ? $given : []);
        foreach ([\CURLOPT_USERAGENT => 'User-Agent', \CURLOPT_REFERER => 'Referer', \CURLOPT_COOKIE => 'Cookie'] as $option => $name) {
            if (\is_string($options[$option] ?? null) && $options[$option] !== '') {
                $pairs[] = [$name, $options[$option]];
            }
        }
        return $pairs;
    }

    /** Puts our functions in front of those of the app. */
    private static function listen(\CurlHandle $handle, CurlState $state, Transfer $transfer): void
    {
        $options = $state->options;
        $state->hasHeaderOut = false;
        if (!$state->isKnown) {
            return;
        }
        // libcurl has one function for this and for what CURLOPT_VERBOSE prints.
        if (empty($options[\CURLOPT_VERBOSE]) && !isset($options[self::DEBUGFUNCTION]) && empty($options[\CURLINFO_HEADER_OUT])) {
            $state->hasHeaderOut = \curl_setopt($handle, \CURLINFO_HEADER_OUT, true);
        }
        $theirs = $options[\CURLOPT_HEADERFUNCTION] ?? null;
        // One that only the app's own class may call isn't ours to call, and PHP writes to a file by itself.
        if (!isset($options[\CURLOPT_WRITEHEADER]) && ($theirs === null || \is_callable($theirs))) {
            $transfer->hearsHeaders = \curl_setopt($handle, \CURLOPT_HEADERFUNCTION, static function ($handle, $line) use ($transfer, $theirs) {
                Agent::quiet(static fn () => $transfer->header($handle, $line));
                return $theirs === null ? \strlen($line) : $transfer->ask($theirs, $handle, $line);
            });
        }
        $theirs = $options[\CURLOPT_WRITEFUNCTION] ?? null;
        if ($state->writes === 'function' && \is_callable($theirs)) {
            $transfer->hearsBody = \curl_setopt($handle, \CURLOPT_WRITEFUNCTION, static function ($handle, $data) use ($transfer, $theirs) {
                Agent::quiet(static fn () => $transfer->body($data));
                return $transfer->ask($theirs, $handle, $data);
            });
        } elseif ($state->writes === 'stdout') {
            $transfer->hearsBody = \curl_setopt($handle, \CURLOPT_WRITEFUNCTION, static function ($handle, $data) use ($transfer) {
                Agent::quiet(static fn () => $transfer->body($data));
                echo $data;
                return \strlen($data);
            });
        } elseif ($state->writes === 'file') {
            $transfer->file = self::placeIn($options[\CURLOPT_FILE]);
        }
        $theirs = $options[\CURLOPT_READFUNCTION] ?? null;
        if ($theirs !== null && \is_callable($theirs)) {
            \curl_setopt($handle, \CURLOPT_READFUNCTION, static function ($handle, $file, $size) use ($transfer, $theirs) {
                $data = $transfer->ask($theirs, $handle, $file, $size);
                Agent::quiet(static fn () => \is_string($data) ? $transfer->call->requestBody($data) : null);
                return $data;
            });
        }
    }

    /** The name of a file on disk that a stream is for, and where it is at. */
    public static function placeIn(mixed $stream): ?array
    {
        $about = \is_resource($stream) ? \stream_get_meta_data($stream) : [];
        return ($about['wrapper_type'] ?? '') === 'plainfile' && \is_file($about['uri'] ?? '') ? [$about['uri'], (int) \ftell($stream)] : null;
    }

    /** Has a request go to the collector, or to where nobody is. Without a rule: to where nobody answers. */
    private static function divert(\CurlHandle $handle, CurlState $state, ?array $rule, string $address): void
    {
        $detour = $rule ? Mocks::detour($rule) : Mocks::silent();
        $state->url = $address;
        $state->refusal = $rule && Mocks::action($rule) === 'fail' ? Mocks::refusal($rule) : null;
        if ($state->refusal !== null) {
            $state->transfer->pause();
        }
        $state->back = [\CURLOPT_URL => $address];
        \curl_setopt($handle, \CURLOPT_URL, $detour);
        foreach (self::WAYS as $option => [$value, $default]) {
            if (\array_key_exists($option, $state->options)) {
                $state->back[$option] = $state->options[$option] ?? $default;
                // Both of these are for one setting of libcurl, and only the other can be taken back.
                \curl_setopt($handle, $option === \CURLOPT_ABSTRACT_UNIX_SOCKET ? \CURLOPT_UNIX_SOCKET_PATH : $option, $value);
            }
        }
        $scheme = \strtolower(\strstr((string) Call::shown($address), ':', true));
        $proxy = $state->options[\CURLOPT_PROXY] ?? null;
        foreach (["{$scheme}_proxy", $scheme === 'https' ? 'HTTPS_PROXY' : '', 'all_proxy', 'ALL_PROXY'] as $name) {
            $proxy ??= $name !== '' && (string) \getenv($name) !== '' ? \getenv($name) : null;
        }
        // One of the environment has to be put back by its name: there is no way back to none set.
        if ((string) $proxy !== '' || (string) \getenv('http_proxy') !== '') {
            $state->back[\CURLOPT_PROXY] = (string) $proxy;
            \curl_setopt($handle, \CURLOPT_PROXY, '');
        }
    }

    private static function putBack(\CurlHandle $handle, array $back): void
    {
        foreach ($back as $option => $value) {
            \curl_setopt($handle, $option, $value);
        }
    }

    /** `$code`: how it ended, by the number that libcurl has for it. Null if the app didn't ask. */
    private static function finish(\CurlHandle $handle, CurlState $state, ?int $code, ?string $body): void
    {
        $text = $state->refusal ?? (\curl_error($handle) ?: ($code ? (string) \curl_strerror($code) : ''));
        $state->transfer->finish($handle, $code, $text, $body);
    }

    /**
     * Take out what was only there for the last request. Not right after that: to
     * set an option makes PHP forget how the request has ended.
     */
    private static function settle(\CurlHandle $handle, CurlState $state): void
    {
        if ($state->hasHeaderOut && empty($state->options[\CURLINFO_HEADER_OUT])) {
            \curl_setopt($handle, \CURLINFO_HEADER_OUT, false);
        }
        self::putBack($handle, $state->back);
        $state->back = [];
    }

    /** What the app gets to know, with the URL it has asked for. */
    private static function info(CurlState $state, mixed $info, ?int $option): mixed
    {
        if ($state->url !== null && \is_array($info)) {
            foreach (['url', 'redirect_url'] as $name) {
                $info[$name] = self::real($state, $info[$name] ?? null);
            }
        }
        return $option === \CURLINFO_EFFECTIVE_URL || $option === \CURLINFO_REDIRECT_URL ? self::real($state, $info) : $info;
    }

    /** A URL as it would be at the backend, if a rule has sent the request elsewhere. */
    private static function real(CurlState $state, mixed $url): mixed
    {
        if ($state->url === null || !\is_string($url) || !\str_starts_with($url, 'http://127.0.0.1:')) {
            return $url;
        }
        $home = Mocks::collector() . '/';
        if (!\str_starts_with($url, $home) || \str_starts_with($url, $home . '__mock/')) {
            return $state->url;
        }
        // libcurl has put together where a redirect leads.
        return \preg_replace('~^((?:[^:/]+://)?[^/?]*).*~s', '$1', $state->url) . \substr($url, \strlen($home) - 1);
    }
}

/** What libcurl does for one curl_exec(): a request, and more of them if it follows a redirect. */
final class Transfer
{
    /** libcurl's numbers for a function of the app that has had enough. */
    private const STOPPED = [23, 42];

    public bool $hearsHeaders = false;
    public bool $hearsBody = false;
    public bool $hasHeadersInBody = false;
    public bool $isDecoded = false;
    /** Where the body is written to: a path and a position. */
    public ?array $file = null;
    private float $began;
    /** The status, text and headers of the response, as long as they are coming in. */
    private ?array $answer = null;
    private bool $isInBody = false;
    private array $trailers = [];
    /** A form, which libcurl puts together. What it separates the fields with is in the headers. */
    private ?array $form = null;

    public function __construct(public Call $call, private ?array $rule)
    {
        $this->began = \hrtime(true) / 1e9;
    }

    /** Calls a function of the app. What it throws ends the request, and curl_exec() doesn't return then. */
    public function ask(callable $theirs, mixed ...$args): mixed
    {
        try {
            return $theirs(...$args);
        } catch (\Throwable $error) {
            Agent::quiet(fn () => $this->call->fail($error::class . ': ' . $error->getMessage()));
            throw $error;
        }
    }

    /** Tells what is known of the request's body. */
    public function sends(array $options, string $method): void
    {
        if ($method === 'POST') {
            $fields = $options[\CURLOPT_POSTFIELDS] ?? null;
            if (\is_array($fields)) {
                $this->form = $fields;
            } elseif (\is_scalar($fields)) {
                $this->call->requestBody((string) $fields);
            }
        } elseif ($method === 'PUT' && ($options[\CURLOPT_READFUNCTION] ?? null) === null) {
            $place = Curl::placeIn($options[\CURLOPT_INFILE] ?? null);
            if ($place) {
                $this->sendsFile($place[0], $place[1], ($options[\CURLOPT_INFILESIZE] ?? -1) >= 0 ? (int) $options[\CURLOPT_INFILESIZE] : null);
            }
        }
    }

    private function sendsFile(string $path, int $from = 0, ?int $size = null): void
    {
        $size ??= \max(0, (int) \filesize($path) - $from);
        $this->call->requestBody((string) \file_get_contents($path, false, null, $from, (int) \min($size, Agent::room(), (int) Agent::setting('body_limit') ?: 256 * 1024)), $size);
    }

    private function sendsForm(string $boundary): void
    {
        $begin = static fn (int|string $name, string $more = '') => "--$boundary\r\nContent-Disposition: form-data; name=\"" . \strtr((string) $name, ['"' => '%22']) . "\"$more\r\n\r\n";
        foreach ($this->form ?? [] as $name => $value) {
            if ($value instanceof \CURLFile) {
                $type = $value->getMimeType() ?: 'application/octet-stream';
                $this->call->requestBody($begin($name, '; filename="' . ($value->getPostFilename() ?: \basename($value->getFilename())) . "\"\r\nContent-Type: $type"));
                \str_contains($value->getFilename(), '://') || $this->sendsFile($value->getFilename());
            } elseif (\is_object($value) && \get_class($value) === 'CURLStringFile') {
                $this->call->requestBody($begin($name, "; filename=\"{$value->postname}\"\r\nContent-Type: {$value->mime}") . $value->data);
            } else {
                foreach (\is_array($value) ? $value : [$value] as $one) {
                    $this->call->requestBody($begin($name) . (\is_scalar($one) || $one instanceof \Stringable ? $one : ''));
                }
            }
            $this->call->requestBody("\r\n");
        }
        $this->call->requestBody("--$boundary--\r\n");
        $this->form = null;
    }

    /** A line of the response's headers. */
    public function header(\CurlHandle $handle, string $line): void
    {
        if ($this->call->isOver) {
            return;
        }
        if (\preg_match('~^HTTP/(\S+) (\d{3}) ?(.*?)\r?\n?$~', $line, $parts)) {
            $sent = \curl_getinfo($handle, \CURLINFO_HEADER_OUT);
            $sent = \is_string($sent) ? $sent : '';
            $status = (int) $parts[2];
            // Others tell to wait for the next one, or come from a proxy.
            if (($status < 200 && $status !== 101) || \str_starts_with($sent, 'CONNECT ')) {
                $this->answer = null;
                return;
            }
            if ($this->call->hasResponse) {
                $this->follow($handle, $sent);
            }
            $this->sent($sent);
            $this->pause();
            $this->answer = [$status, $parts[3], [], \str_starts_with($parts[1], '2') || \str_starts_with($parts[1], '3')];
            $this->isInBody = false;
        } elseif ($this->answer && \trim($line) === '') {
            [$status, $text, $headers, $isHttp2] = $this->answer;
            $isPacked = $this->isDecoded && \in_array('content-encoding', \array_map(static fn (array $pair) => \strtolower($pair[0]), $headers), true);
            $this->call->response($status, $text, $headers, ($isPacked ? ['decoded' => true] : []) + ($isHttp2 ? ['http2' => true] : []));
            $this->answer = null;
            $this->isInBody = true;
        } elseif ($this->answer) {
            \array_push($this->answer[2], ...Call::pairs([$line]));
        } elseif ($this->isInBody) {
            \array_push($this->trailers, ...Call::pairs([$line]));
        }
    }

    /** It goes on with another request. */
    private function follow(\CurlHandle $handle, string $sent): void
    {
        $this->call->end();
        $url = Call::shown((string) \curl_getinfo($handle, \CURLINFO_EFFECTIVE_URL)) ?? $this->call->url;
        $this->call = new Call(\preg_match('/^(\S+) /', $sent, $parts) ? $parts[1] : 'GET', $url, []);
        $this->rule = null;
    }

    /** The header block that went out. */
    private function sent(string $block): void
    {
        $headers = Call::pairs(\array_slice(\explode("\r\n", $block), 1));
        if ($headers) {
            $this->call->requestHeaders($headers);
        }
        if ($this->form !== null && \preg_match('/^content-type:[^\r\n]*boundary=([^\s;]+)/mi', $block, $parts)) {
            $this->sendsForm($parts[1]);
        }
    }

    /** Hold the response back for as long as a rule says. libcurl does nothing else meanwhile. */
    public function pause(): void
    {
        $seconds = Mocks::delay($this->rule);
        if ($seconds > 0) {
            $this->rule = null;
            Mocks::wait($this->began + $seconds - \hrtime(true) / 1e9);
        }
    }

    /** Bytes that go to the app. */
    public function body(string $data): void
    {
        // With CURLOPT_HEADER the headers are among them, each line by itself.
        if ($this->hasHeadersInBody && (!$this->isInBody || (\str_starts_with($data, 'HTTP/') && \strpos($data, "\n") === \strlen($data) - 1))) {
            return;
        }
        $this->call->responseBody($data);
    }

    public function finish(\CurlHandle $handle, ?int $code, string $error, ?string $body): void
    {
        if ($this->form !== null) {
            $this->sendsForm('form');
        }
        $status = (int) \curl_getinfo($handle, \CURLINFO_RESPONSE_CODE);
        if (!$this->call->hasResponse && $status && !$error) {
            $this->call->response($status, '', []);
        }
        if (!$this->hearsBody) {
            $this->tellBody($handle, $body);
        }
        if ($code === null) {
            $size = \curl_getinfo($handle, \CURLINFO_CONTENT_LENGTH_DOWNLOAD);
            if ($error !== '' || !$this->call->hasResponse) {
                $this->call->fail($error ?: 'taken back before a response came');
            } else {
                $this->call->end($size > 0 && \curl_getinfo($handle, \CURLINFO_SIZE_DOWNLOAD) < $size);
            }
        } elseif ($code === 0) {
            $this->call->end(false, $this->trailers);
        } elseif (\in_array($code, self::STOPPED, true) && $this->call->hasResponse) {
            $this->call->end(true);
        } else {
            $this->call->fail($error);
        }
    }

    private function tellBody(\CurlHandle $handle, ?string $body): void
    {
        $size = (int) \curl_getinfo($handle, \CURLINFO_SIZE_DOWNLOAD);
        if ($body !== null && $body !== '') {
            $this->call->responseBody($this->hasHeadersInBody ? \substr($body, (int) \curl_getinfo($handle, \CURLINFO_HEADER_SIZE)) : $body);
        } elseif ($this->file) {
            $data = (string) \file_get_contents($this->file[0], false, null, $this->file[1], \min(Agent::room(), (int) Agent::setting('body_limit') ?: 256 * 1024));
            $this->call->responseBody($this->hasHeadersInBody ? '' : $data, \max($size, \strlen($data)));
        } else {
            $this->call->responseBody('', $size);
        }
    }

    public function dropped(): void
    {
        $this->call->end(true);
    }
}
