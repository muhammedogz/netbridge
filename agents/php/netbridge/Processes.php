<?php
namespace _NetBridge;

/**
 * PHP that the app starts. `php artisan serve` does so for the server, with only
 * those variables that it knows, and with a router script, which up to PHP 8.3
 * is run without an auto_prepend_file.
 */
final class Processes
{
    private const PHP = '~(?:^|[/\\\\])php[\d.]*(?:\.exe)?$~i';
    private const WORD = '~(?:\'[^\']*\'|"[^"]*"|[^\s\'"])+~';

    /** Whether the last command was one. */
    private static bool $isPhp = false;

    public static function command(mixed $command): mixed
    {
        self::$isPhp = false;
        if (!\is_string($command) && !\is_array($command)) {
            return $command;
        }
        $isList = \is_array($command);
        $words = $isList ? \array_values($command) : [];
        if (!$isList) {
            \preg_match_all(self::WORD, $command, $found, \PREG_OFFSET_CAPTURE);
            $words = \array_map(static fn (array $word) => \trim($word[0], '\'"'), $found[0]);
        }
        $first = ($words[0] ?? '') === 'exec' ? 1 : 0;
        self::$isPhp = \is_string($words[$first] ?? null) && \preg_match(self::PHP, $words[$first]) === 1;
        $last = \count($words) - 1;
        if (!self::$isPhp || \PHP_VERSION_ID >= 80400 || !\in_array('-S', $words, true) || !self::isRouter($words, $last)) {
            return $command;
        }
        $ours = \dirname(__DIR__) . \DIRECTORY_SEPARATOR . 'router.php';
        // What the command gets if it isn't given an environment. See below for the other case.
        \putenv('NETBRIDGE_PHP_ROUTER=' . \realpath($words[$last]));
        if ($isList) {
            $words[$last] = $ours;
            return $words;
        }
        [$word, $at] = $found[0][$last];
        return \substr_replace($command, \escapeshellarg($ours), $at, \strlen($word));
    }

    /** Whether that is a file for `php -S`, and not what an option is set to. */
    private static function isRouter(array $words, int $at): bool
    {
        return !\in_array($words[$at - 1], ['-S', '-t', '-c', '-d', '-z'], true) && $words[$at][0] !== '-' && \is_file($words[$at]);
    }

    public static function environment(mixed $env): mixed
    {
        // The app may have it from $_SERVER, see Agent::hide().
        if (\is_array($env) && ($env['NETBRIDGE_TOKEN'] ?? null) === '') {
            $env['NETBRIDGE_TOKEN'] = Agent::setting('token');
        }
        if (!self::$isPhp || !\is_array($env)) {
            return $env;
        }
        $given = [];
        foreach ($env as $name => $value) {
            if (\is_string($name)) {
                $given[$name] = (string) $value;
            } elseif (\str_contains((string) $value, '=')) {
                [$name, $value] = \explode('=', (string) $value, 2);
                $given[$name] = $value;
            }
        }
        $router = (string) \getenv('NETBRIDGE_PHP_ROUTER');
        $ours = [];
        if ($router !== '' && ($given['NETBRIDGE_PHP_ROUTER'] ?? '') !== $router) {
            $ours['NETBRIDGE_PHP_ROUTER'] = $router;
        }
        if (!isset($given['NETBRIDGE_PORT'])) {
            foreach (['port', 'token', 'body_limit', 'quiet', 'debug', 'php_cache'] as $name) {
                $value = Agent::setting($name);
                if ($value !== '') {
                    $ours['NETBRIDGE_' . \strtoupper($name)] = $value;
                }
            }
            $home = \dirname(__DIR__) . \DIRECTORY_SEPARATOR;
            $ours['NETBRIDGE_PHP_PREPEND'] = $home . 'prepend.php';
            $ours['NETBRIDGE_PHP_APPEND'] = $home . 'append.php';
            $folders = $given['PHP_INI_SCAN_DIR'] ?? '';
            $ours['PHP_INI_SCAN_DIR'] = \str_contains($folders, $home . 'ini') ? $folders : $folders . \PATH_SEPARATOR . $home . 'ini';
        }
        // The app's own stay as they are, in one list or the other.
        return $ours + \array_filter($env, static fn ($value, $name) => !isset($ours[$name]) && !(\is_int($name) && isset($ours[\strstr((string) $value, '=', true)])), \ARRAY_FILTER_USE_BOTH);
    }
}
