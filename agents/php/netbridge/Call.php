<?php
namespace _NetBridge;

/** One call, as it is told to the collector. Every method sends a message. After the last one they do nothing. */
final class Call
{
    /** Milliseconds between two messages that have nothing but a number of bytes. */
    private const COUNT_EVERY = 100;

    private static int $count = 0;
    private static ?string $random = null;
    private static ?int $limit = null;

    public bool $isOver = false;
    public bool $hasResponse = false;
    public string $id;
    private int $pid;
    /** What to add to the ticks of the clock that never jumps. */
    private float $since;
    /** Bytes of each body that may still be passed on, and those that are only counted but not told yet. */
    private array $room;
    private array $counted = ['request' => 0, 'body' => 0];
    private float $toldAt = 0;

    /** `$ts`: when it began, if that isn't now. */
    public function __construct(string $method, public string $url, array $headers, ?array $rule = null, array $more = [], ?float $ts = null)
    {
        $this->pid = (int) \getmypid();
        self::$random ??= \bin2hex(\random_bytes(4));
        $this->id = $this->pid . '-' . self::$random . '-' . ++self::$count;
        $this->since = \microtime(true) * 1000 - \hrtime(true) / 1e6;
        self::$limit ??= (int) (Agent::setting('body_limit') ?: 256 * 1024);
        $this->room = ['request' => self::$limit, 'body' => self::$limit];
        $message = ['pid' => $this->pid, 'method' => $method, 'url' => $url, 'headers' => $headers] + $more;
        if (($more['source'] ?? '') !== 'inbound') {
            $message += ['stack' => Stack::lines()];
            $request = Inbound::current();
            if ($request) {
                $message['parentId'] = $request->id;
            }
        }
        if ($rule) {
            $message['mocked'] = $rule['id'];
            $message['mockAction'] = Mocks::action($rule);
        }
        $this->tell('start', $message, $ts);
    }

    private function tell(string $phase, array $message, ?float $ts = null): void
    {
        // After a fork the call is that of the parent.
        if ($this->isOver || $this->pid !== \getmypid()) {
            return;
        }
        $this->toldAt = $ts ?? $this->since + \hrtime(true) / 1e6;
        Link::send(['id' => $this->id, 'phase' => $phase, 'ts' => $this->toldAt] + $message);
    }

    /** The headers as they go out. */
    public function requestHeaders(array $headers): void
    {
        $this->tell('request', ['headers' => $headers]);
    }

    public function requestBody(string $data, ?int $size = null): void
    {
        $this->piece('request', $data, $size);
    }

    /** `$more`: `decoded` if the body comes without its content-encoding, and `http2`. */
    public function response(int $status, string $text, array $headers, array $more = []): void
    {
        $this->hasResponse = true;
        $this->tell('response', ['status' => $status, 'statusText' => $text, 'headers' => $headers] + $more);
    }

    /** `$size`: how many bytes there were, if `$data` is only the start of them. */
    public function responseBody(string $data, ?int $size = null): void
    {
        $this->piece('body', $data, $size);
    }

    private function piece(string $phase, string $data, ?int $size): void
    {
        $size ??= \strlen($data);
        if ($this->isOver || $size === 0) {
            return;
        }
        $part = \substr($data, 0, \min($this->room[$phase], Agent::room()));
        $this->room[$phase] -= \strlen($part);
        $size += $this->counted[$phase];
        if ($part === '' && $this->since + \hrtime(true) / 1e6 - $this->toldAt < self::COUNT_EVERY) {
            $this->counted[$phase] = $size;
            return;
        }
        $this->counted[$phase] = 0;
        $message = $part === '' ? [] : ['body' => \base64_encode($part)];
        if ($size > \strlen($part)) {
            $message['size'] = $size;
        }
        $this->tell($phase, $message);
    }

    /** `$isCancelled`: the app didn't want the rest of the body. */
    public function end(bool $isCancelled = false, array $trailers = []): void
    {
        $this->finish('end', ($isCancelled ? ['cancelled' => true] : []) + ($trailers ? ['trailers' => $trailers] : []));
    }

    public function fail(string $error): void
    {
        $this->finish('error', ['error' => $error]);
    }

    private function finish(string $phase, array $message): void
    {
        if ($this->counted['request']) {
            $this->tell('request', ['size' => $this->counted['request']]);
        }
        if ($this->counted['body']) {
            $message['size'] = $this->counted['body'];
        }
        $this->tell($phase, $message);
        $this->isOver = true;
    }

    /** Lines of headers as names and values. */
    public static function pairs(array $lines): array
    {
        $pairs = [];
        foreach ($lines as $line) {
            $at = \is_string($line) ? \strpos($line, ':') : false;
            if ($at) {
                $pairs[] = [\substr($line, 0, $at), \trim(\substr($line, $at + 1))];
            }
        }
        return $pairs;
    }

    /** A URL without the name and the password that may be in it. Null if it isn't one of HTTP. */
    public static function shown(string $url): ?string
    {
        $url = \trim($url);
        if ($url !== '' && !\str_contains($url, '://')) {
            // libcurl guesses by the name.
            $url = \preg_match('~^(?:ftp|dict|ldap|imap|smtp|pop3)\.~i', $url) ? '' : "http://$url";
        }
        if (!\preg_match('~^https?://[^/?#]~i', $url)) {
            return null;
        }
        return \preg_replace(['~#.*~s', '~^([^:]+://)[^/?@]*@~'], ['', '$1'], $url);
    }

    /** Whether that is netbridge itself. An app may read the list of its calls, or change the mock rules. */
    public static function isOwn(string $url): bool
    {
        return \preg_match('~^http://(?:127\.0\.0\.1|localhost):' . (int) Agent::setting('port') . '(?:[/?]|$)~i', $url) === 1;
    }
}

/** The request that the app's server is handling. PHP does so with one process, or one thread, for each. */
final class Inbound
{
    private static ?Call $request = null;

    /** It is told of with the first call that is made for it, so that one without any costs nothing. */
    public static function current(): ?Call
    {
        if (self::$request || \in_array(\PHP_SAPI, ['cli', 'phpdbg', 'embed'], true) || !isset($_SERVER['REQUEST_URI'])) {
            return self::$request;
        }
        $headers = [];
        foreach ($_SERVER as $name => $value) {
            if (\is_string($value) && (\str_starts_with((string) $name, 'HTTP_') || $name === 'CONTENT_TYPE' || $name === 'CONTENT_LENGTH') && $value !== '') {
                $headers[\strtolower(\strtr(\preg_replace('/^HTTP_/', '', $name), '_', '-'))] = $value;
            }
        }
        $isSecure = !\in_array(\strtolower((string) ($_SERVER['HTTPS'] ?? '')), ['', 'off'], true);
        $host = $_SERVER['HTTP_HOST'] ?? (($_SERVER['SERVER_NAME'] ?? 'localhost') . ':' . ($_SERVER['SERVER_PORT'] ?? 80));
        $uri = (string) $_SERVER['REQUEST_URI'];
        $url = \preg_match('~^https?://~i', $uri) ? $uri : ($isSecure ? 'https' : 'http') . "://$host$uri";
        $more = ['source' => 'inbound'] + (\str_starts_with($_SERVER['SERVER_PROTOCOL'] ?? '', 'HTTP/2') ? ['http2' => true] : []);
        if (\PHP_SAPI === 'cli-server') {
            Link::send(['kind' => 'listen', 'pid' => (int) \getmypid(), 'port' => (int) ($_SERVER['SERVER_PORT'] ?? 0)]);
        }
        $pairs = \array_map(static fn ($name) => [$name, $headers[$name]], \array_keys($headers));
        self::$request = new Call($_SERVER['REQUEST_METHOD'] ?? 'GET', $url, $pairs, null, $more, (float) ($_SERVER['REQUEST_TIME_FLOAT'] ?? \microtime(true)) * 1000);
        return self::$request;
    }

    public static function end(): void
    {
        if (self::$request && !self::$request->isOver) {
            self::$request->response((int) (\http_response_code() ?: 200), '', Call::pairs(\headers_list()));
            self::$request->end();
        }
    }
}
