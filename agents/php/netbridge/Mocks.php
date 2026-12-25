<?php
namespace _NetBridge;

/**
 * Mock rules. The collector has them, and sends a new list whenever they change.
 * A call that a rule answers goes to the collector, which knows how to.
 */
final class Mocks
{
    /** @var resource[]|null a connection to ourselves, for its port */
    private static ?array $nobody = null;
    /** @var resource|null */
    private static $silent = null;

    /** The first rule that applies to a call. */
    public static function rule(string $method, string $url): ?array
    {
        foreach (Link::rules() as $rule) {
            if (self::matches($rule, \strtoupper($method), $url)) {
                return $rule;
            }
        }
        return null;
    }

    private static function matches(array $rule, string $method, string $url): bool
    {
        if (!$rule['enabled'] || ($rule['method'] !== '' && $rule['method'] !== $method)) {
            return false;
        }
        if ($rule['exact'] ?? false) {
            return $url === $rule['url'];
        }
        $url = \strtolower($url);
        // `*` is for anything, so that what is between two of them can be looked for from left to right.
        $others = \explode('*', \strtolower($rule['url']));
        $first = \array_shift($others);
        if (!$others) {
            return \str_contains($url, $first);
        }
        if (!\str_starts_with($url, $first)) {
            return false;
        }
        $last = \array_pop($others);
        $at = \strlen($first);
        foreach ($others as $part) {
            $found = \strpos($url, $part, $at);
            if ($found === false) {
                return false;
            }
            $at = $found + \strlen($part);
        }
        return \strlen($url) - $at >= \strlen($last) && \str_ends_with($url, $last);
    }

    /** `response` and `fail` keep a call from the real backend, `delay` holds the answer back. */
    public static function action(array $rule): string
    {
        return !empty($rule['fail']) ? 'fail' : (!empty($rule['response']) ? 'response' : 'delay');
    }

    /** In seconds. */
    public static function delay(?array $rule): float
    {
        return ($rule['delayMs'] ?? 0) / 1000;
    }

    /** Where a call goes that a rule keeps from its backend. Null if it goes there after all. */
    public static function detour(?array $rule): ?string
    {
        return match ($rule === null ? 'delay' : self::action($rule)) {
            'response' => self::collector() . '/__mock/' . \rawurlencode($rule['id']) . '?key=' . self::key($rule),
            'fail' => 'http://127.0.0.1:' . self::nobody() . '/',
            default => null,
        };
    }

    /**
     * What the collector answers for this rule to, and for nothing else. An app
     * may print where its calls went, and that mustn't have the token in it.
     */
    private static function key(array $rule): string
    {
        return \hash_hmac('sha256', $rule['id'], Agent::setting('token'));
    }

    /** A header that has the collector answer a call for the URL of its backend. */
    public static function header(array $rule): string
    {
        return 'x-netbridge-mock: ' . \rawurlencode($rule['id']) . '.' . self::key($rule);
    }

    public static function collector(): string
    {
        return 'http://127.0.0.1:' . Agent::setting('port');
    }

    /** What a call fails with if a rule says so. */
    public static function refusal(array $rule): string
    {
        return "Connection refused ({$rule['fail']})";
    }

    /**
     * A port that belongs to this process, and that nobody listens at. It is the one
     * of a connection, as macOS doesn't answer at all at a port that was only bound.
     */
    private static function nobody(): string
    {
        if (!self::$nobody) {
            $server = \stream_socket_server('tcp://127.0.0.1:0');
            $client = \stream_socket_client('tcp://' . \stream_socket_get_name($server, false), $code, $text, 1);
            self::$nobody = [$client, \stream_socket_accept($server, 1)];
            \fclose($server);
        }
        return self::portOf(\stream_socket_get_name(self::$nobody[0], false));
    }

    /** A server that never answers. */
    public static function silent(): string
    {
        self::$silent ??= \stream_socket_server('tcp://127.0.0.1:0');
        return 'http://127.0.0.1:' . self::portOf(\stream_socket_get_name(self::$silent, false)) . '/';
    }

    private static function portOf(string $name): string
    {
        return \substr($name, \strrpos($name, ':') + 1);
    }

    public static function wait(float $seconds): void
    {
        $until = \hrtime(true) / 1e9 + $seconds;
        while ($seconds > 0) {
            \usleep((int) \ceil($seconds * 1e6));
            // A timer on Windows can go off early. Elsewhere only a signal ends it, and the app may be waiting for that.
            $seconds = \PHP_OS_FAMILY === 'Windows' ? $until - \hrtime(true) / 1e9 : 0;
        }
    }
}
