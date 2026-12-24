<?php
namespace _NetBridge;

/**
 * file_get_contents(), fopen() and others, for a URL. What the request looks like
 * is in the context that the app gives them, and the headers of the response are
 * in $http_response_header, those of each response if there was a redirect.
 */
final class Streams
{
    /** At which place the context is among the arguments, and what stands before it by default. */
    private const CONTEXT = [
        'file_get_contents' => [null, false], 'fopen' => [null, 'r', false], 'file' => [null, 0],
        'readfile' => [null, false], 'copy' => [null, null], 'get_headers' => [null, false],
    ];
    /** Redirects that PHP follows. */
    private const REDIRECTS = [301, 302, 303, 307, 308];

    public static function before(string $function, array $args, Pending $pending): ?array
    {
        $url = Call::shown($args[0]);
        if ($url === null || Call::isOwn($url)) {
            return null;
        }
        $at = \count(self::CONTEXT[$function]);
        $context = \is_resource($args[$at] ?? null) ? $args[$at] : \stream_context_get_default();
        $all = \stream_context_get_options($context);
        $options = $all['http'] ?? [];
        $method = (string) ($options['method'] ?? 'GET');
        $rule = Mocks::rule($method, $url);
        $began = \hrtime(true);
        $call = new Call($method, $url, self::headers($url, $options), $rule);
        if (\is_string($options['content'] ?? null)) {
            $call->requestBody($options['content']);
        }
        $delay = Mocks::delay($rule);
        $detour = Mocks::detour($rule);
        $patience = (float) ($options['timeout'] ?? \ini_get('default_socket_timeout'));
        if ($delay > $patience && $patience >= 0) {
            // The app doesn't wait that long, and PHP is to say so.
            $detour = Mocks::silent();
            $delay = 0;
        } elseif ($rule && Mocks::action($rule) === 'fail') {
            Mocks::wait($delay);
            $delay = 0;
        }
        $flags = $args[1] ?? 0;
        $pending->after = static function (mixed $result, ?array $headers) use ($function, $call, $rule, $delay, $began, $flags, $options): ?array {
            Mocks::wait($delay - (\hrtime(true) - $began) / 1e9);
            self::after($function, $call, $result, $headers ?? self::lastHeaders(), (int) $flags, $rule, $options);
            return null;
        };
        // Many an app has an error handler that makes an exception of a warning.
        $pending->thrown = static function () use ($call, $rule): void {
            $answer = \array_slice(self::answers(self::lastHeaders() ?? []), -1)[0] ?? null;
            if ($rule && Mocks::action($rule) === 'fail') {
                $call->fail(Mocks::refusal($rule));
            } elseif ($answer && $answer[0] >= 400) {
                $call->response(...$answer);
                $call->end(true);
            } else {
                $call->fail('the error handler of the app has thrown an exception for it');
            }
        };
        if ($detour === null) {
            return null;
        }
        unset($all['http']['proxy'], $all['http']['request_fulluri']);
        $changed = \array_replace(self::CONTEXT[$function], \array_slice($args, 0, $at));
        if (self::canStay($url, $rule, $detour, $options)) {
            $all['http']['proxy'] = \preg_replace('~^http:(.*?)/?(?:__mock.*)?$~', 'tcp:$1', $detour);
            if (\str_starts_with($detour, Mocks::collector())) {
                $own = $options['header'] ?? [];
                $header = Mocks::header($rule);
                $all['http']['header'] = \is_array($own) ? [$header, ...\array_values($own)] : "$header\r\n$own";
            }
        } else {
            $changed[0] = $detour;
        }
        $changed[$at] = \stream_context_create($all, \array_diff_key(\stream_context_get_params($context), ['options' => 0]));
        return $changed;
    }

    /**
     * Whether a call can keep its URL, which PHP has in its warnings and in what it
     * tells of a stream. It goes elsewhere then by way of a proxy, and to one PHP
     * sends a call for https in another way.
     */
    private static function canStay(string $url, ?array $rule, string $detour, array $options): bool
    {
        if (!\str_starts_with($detour, Mocks::collector())) {
            return true;
        }
        // A redirect would go through the proxy as well.
        $status = $rule['response']['status'] ?? 200;
        return \preg_match('~^http://[!-\~]+$~i', $url) === 1 && !($options['follow_location'] ?? ($status >= 300 && $status < 400));
    }

    private static function lastHeaders(): ?array
    {
        return \function_exists('http_get_last_response_headers') ? \http_get_last_response_headers() : null;
    }

    /** The headers that PHP sends. */
    private static function headers(string $url, array $options): array
    {
        $own = $options['header'] ?? [];
        $pairs = Call::pairs(\is_array($own) ? $own : \preg_split('/\r?\n/', (string) $own));
        $names = \array_map(static fn (array $pair) => \strtolower($pair[0]), $pairs);
        $agent = (string) ($options['user_agent'] ?? \ini_get('user_agent'));
        $added = ['Host' => \preg_replace('~^[^:]+://([^/?]*).*~s', '$1', $url), 'Connection' => 'close'];
        if ($agent !== '') {
            $added['User-Agent'] = $agent;
        }
        if (\is_string($options['content'] ?? null) && $options['content'] !== '') {
            $added += ['Content-Length' => (string) \strlen($options['content']), 'Content-Type' => 'application/x-www-form-urlencoded'];
        }
        foreach ($added as $name => $value) {
            if (!\in_array(\strtolower($name), $names, true)) {
                $pairs[] = [$name, $value];
            }
        }
        return $pairs;
    }

    private static function after(string $function, Call $call, mixed $result, ?array $lines, int $flags, ?array $rule, array $options): void
    {
        if ($function === 'get_headers' && \is_array($result) && isset($result[0], $result[1])) {
            $lines = $result;
        }
        $error = '';
        if ($result === false) {
            $last = \error_get_last()['message'] ?? '';
            // PHP 8.6 leaves the URL out.
            $error = \preg_match("~\\b$function\\((?:http|\\))~i", $last) ? \preg_replace('~^.*?\): (?:Failed to open stream: )?~is', '', $last) : 'the request failed';
        }
        $answers = self::answers($lines ?? []);
        // If nothing came, the headers are those of an earlier call.
        $isAnswer = $answers && ($result !== false || \str_contains($error, 'HTTP/') || ($error === 'the request failed' && \end($answers)[0] >= 400));
        if (!$isAnswer) {
            $call->fail($rule && Mocks::action($rule) === 'fail' ? Mocks::refusal($rule) : \trim($error));
            return;
        }
        while (true) {
            [$status, $text, $headers] = \array_shift($answers);
            $call->response($status, $text, $headers);
            if (!$answers) {
                break;
            }
            $call->end();
            $location = '';
            foreach ($headers as [$name, $value]) {
                $location = \strcasecmp($name, 'location') === 0 ? $value : $location;
            }
            $call = new Call($status === 307 || $status === 308 ? (string) ($options['method'] ?? 'GET') : 'GET', self::resolve($call->url, $location), []);
        }
        // PHP takes a body out of its chunks, unless it is told not to.
        $isChunked = ($options['auto_decode'] ?? true) === false && \preg_grep('/^transfer-encoding: *chunked/i', $lines ?? []);
        if (\is_resource($result)) {
            Reads::begin($result, $call, $headers, $isChunked ? new Chunks() : null);
            return;
        }
        if (\is_string($result)) {
            $call->responseBody($isChunked ? (new Chunks())->body($result) : $result);
        } elseif (\is_array($result) && $function === 'file') {
            $call->responseBody(\implode($flags & \FILE_IGNORE_NEW_LINES ? "\n" : '', $result));
        } elseif (\is_int($result)) {
            $call->responseBody('', $result);
        }
        $call->end();
    }

    /** The responses in a list of header lines: status, text and headers of each. */
    public static function answers(array $lines): array
    {
        $answers = [];
        foreach ($lines as $line) {
            if (\is_string($line) && \preg_match('~^HTTP/\S+ (\d{3}) ?(.*)$~', $line, $parts)) {
                $answers[] = [(int) $parts[1], \trim($parts[2]), []];
            } elseif ($answers) {
                \array_push($answers[\count($answers) - 1][2], ...Call::pairs([$line]));
            }
        }
        // `100 Continue` tells to wait for another.
        return \array_values(\array_filter($answers, static fn (array $answer) => $answer[0] >= 200 || $answer[0] === 101));
    }

    /** Where a redirect leads. */
    private static function resolve(string $url, string $location): string
    {
        if (\preg_match('~^https?://~i', $location)) {
            return Call::shown($location) ?? $url;
        }
        \preg_match('~^([^:]+:)(//[^/?]*)([^?]*)~', $url, $parts);
        if (\str_starts_with($location, '//')) {
            return $parts[1] . $location;
        }
        return $parts[1] . $parts[2] . (\str_starts_with($location, '/') ? '' : (\preg_replace('~[^/]*$~', '', $parts[3]) ?: '/')) . $location;
    }
}

/** The body of a response that the app has a stream for. A filter would tell all of it, but PHP reads ahead with one: a stream of events would come late. */
final class Reads
{
    /** With that many of them it is time to look for those that the app has let go of. */
    private static int $many = 1;

    /** @param resource $stream */
    public static function begin($stream, Call $call, array $headers, ?Chunks $chunks): void
    {
        $size = null;
        foreach ($headers as [$name, $value]) {
            $size = \strcasecmp($name, 'content-length') === 0 ? (int) $value : $size;
        }
        self::sweep();
        Hooks::$streams[\get_resource_id($stream)] = [$call, $size, $chunks];
    }

    /** PHP closes a stream that no variable has any longer, and tells nobody. */
    private static function sweep(): void
    {
        if (\count(Hooks::$streams) < self::$many || !\function_exists('get_resources')) {
            return;
        }
        $open = [];
        foreach (\get_resources('stream') as $stream) {
            $open[\get_resource_id($stream)] = true;
        }
        foreach (\array_keys(\array_diff_key(Hooks::$streams, $open)) as $id) {
            self::over($id, false);
        }
        self::$many = 2 * \count(Hooks::$streams) + 1;
    }

    public static function before(string $function, array $args, Pending $pending): ?array
    {
        $stream = $args[0] ?? null;
        $id = \is_resource($stream) ? \get_resource_id($stream) : 0;
        if (!isset(Hooks::$streams[$id])) {
            return null;
        }
        if ($function === 'fclose') {
            self::over($id, \stream_get_meta_data($stream)['eof']);
            return null;
        }
        $pending->after = static function (mixed $result) use ($id, $stream): ?array {
            if (!isset(Hooks::$streams[$id])) {
                return null;
            }
            [$call, $left, $chunks] = Hooks::$streams[$id];
            $result = $chunks && \is_string($result) ? $chunks->body($result) : $result;
            $size = \is_string($result) ? \strlen($result) : (int) $result;
            $call->responseBody(\is_string($result) ? $result : '', $size);
            if ($left !== null) {
                Hooks::$streams[$id][1] = $left -= $size;
            }
            if ($left !== null ? $left <= 0 : ($chunks?->isDone || \is_resource($stream) && \stream_get_meta_data($stream)['eof'])) {
                self::over($id, true);
            }
            return null;
        };
        return null;
    }

    private static function over(int $id, bool $isWhole): void
    {
        [$call, $left, $chunks] = Hooks::$streams[$id];
        unset(Hooks::$streams[$id]);
        $call->end(!$isWhole && $left !== 0 && !$chunks?->isDone);
    }

    public static function end(): void
    {
        foreach (\array_keys(Hooks::$streams) as $id) {
            self::over($id, false);
        }
    }
}

/** Takes the sizes out of a body that comes in chunks. */
final class Chunks
{
    public bool $isDone = false;
    private string $rest = '';
    /** Bytes left of this chunk, with the end of line behind it. */
    private int $left = 0;

    public function body(string $data): string
    {
        $data = $this->rest . $data;
        $this->rest = '';
        $body = '';
        while ($data !== '' && !$this->isDone) {
            if ($this->left > 0) {
                $part = \substr($data, 0, $this->left);
                $this->left -= \strlen($part);
                $data = \substr($data, \strlen($part));
                // The last two bytes are that end of line, or what there is of it.
                $body .= \substr($part, 0, \max(0, \strlen($part) - \max(0, 2 - $this->left)));
                continue;
            }
            $end = \strpos($data, "\n");
            if ($end === false) {
                $this->rest = $data;
                break;
            }
            $size = (int) \hexdec(\trim(\explode(';', \substr($data, 0, $end))[0]));
            $data = \substr($data, $end + 1);
            $this->isDone = $size === 0;
            $this->left = $size + 2;
        }
        return $body;
    }
}
