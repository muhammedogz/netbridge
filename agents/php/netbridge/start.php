<?php
/**
 * netbridge in a PHP process: tells the collector about its HTTP calls, in the
 * way that docs/agents.md describes.
 *
 * One rule goes for everything in here: the app must not notice. Whatever goes
 * wrong in this code, a call is made as if it weren't there.
 */
namespace _NetBridge;

final class Agent
{
    /** Whether there is a collector to tell about calls, and all that it takes to do so. */
    public static bool $isOn = false;
    /**
     * Whether the app calls some functions of curl by a name in a string. We can't
     * see that, so there may be options that we don't know of.
     */
    public static bool $isWary = false;
    private static bool $hasSignals = false;
    private static ?\Closure $mute = null;

    public static function start(): void
    {
        self::$hasSignals = \function_exists('pcntl_async_signals') && \function_exists('pcntl_signal_dispatch');
        // An app may have turned some of them off.
        $needs = ['stream_socket_client', 'stream_select', 'stream_wrapper_register', 'set_error_handler', 'register_shutdown_function', 'debug_backtrace'];
        self::$isOn = (int) self::setting('port') > 0 && \class_exists('PhpToken') && \array_filter($needs, 'function_exists') === $needs;
        if (!self::$isOn) {
            return;
        }
        require __DIR__ . '/hooks.php';
        require __DIR__ . '/Cache.php';
        self::$isOn = \stream_wrapper_register(Source::SCHEME, Source::class);
        \register_shutdown_function([self::class, 'atEnd']);
    }

    /** One of the settings in ini/netbridge.ini. */
    public static function setting(string $name): string
    {
        $value = \get_cfg_var("netbridge.$name");
        return \is_string($value) && $value !== '' ? $value : (string) \getenv('NETBRIDGE_' . \strtoupper($name));
    }

    /** Loads a class of ours once it is needed: most requests make no calls. */
    public static function load(string ...$names): void
    {
        foreach ($names as $name) {
            \class_exists(__NAMESPACE__ . "\\$name", false) || require __DIR__ . "/$name.php";
        }
    }

    /**
     * Do that in a way that the app doesn't notice: its error handler hears of
     * nothing, and no error gets out. A signal waits until this is over, as its
     * handler may throw an exception, which has to get to the app.
     */
    public static function quiet(\Closure $do, mixed $otherwise = null): mixed
    {
        $signals = self::$hasSignals && \pcntl_async_signals(false);
        \set_error_handler(self::$mute ??= static fn () => true);
        try {
            return $do();
        } catch (\Throwable $error) {
            self::trouble($error);
            return $otherwise;
        } finally {
            \restore_error_handler();
            if ($signals) {
                \pcntl_async_signals(true);
                \pcntl_signal_dispatch();
            }
        }
    }

    private static function trouble(\Throwable $error): void
    {
        if (self::setting('debug') !== '') {
            \error_log("[netbridge] error in the PHP agent\n$error");
        }
    }

    /** Runs after the other functions for the end of a request, in which the app may still make calls. */
    public static function atEnd(int $round = 0): void
    {
        if ($round === 0) {
            self::quiet(static fn () => Cache::save());
        }
        if ($round < 2) {
            \register_shutdown_function([self::class, 'atEnd'], $round + 1);
        } elseif (\class_exists(__NAMESPACE__ . '\Link', false)) {
            // PHP destroys what is left in the order in which it was made, and
            // the objects of a client may finish their calls when that happens.
            Link::$last = new AtLast();
        }
    }

    /** How many bytes we may use. The app has a limit, and it mustn't reach that because of us. */
    public static function room(): int
    {
        $limit = \trim((string) \ini_get('memory_limit'));
        $bytes = (int) $limit * (['k' => 1 << 10, 'm' => 1 << 20, 'g' => 1 << 30][\strtolower(\substr($limit, -1))] ?? 1);
        return $bytes <= 0 ? \PHP_INT_MAX : \max(0, \intdiv($bytes - \memory_get_usage(), 4));
    }
}

final class AtLast
{
    public function __destruct()
    {
        Agent::quiet(static fn () => Link::close());
    }
}

require __DIR__ . '/Source.php';
require __DIR__ . '/Script.php';
Agent::quiet(static fn () => Agent::start());
