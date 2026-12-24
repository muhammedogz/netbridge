<?php
namespace _NetBridge;

/** The lines of code that a call is made from. */
final class Stack
{
    /** Levels of the stack to look at, and lines of the app to keep. */
    private const MAX_FRAMES = 100;
    private const MAX_LINES = 5;
    /** Packages that send what others ask them to. */
    private const CLIENTS = '~^(?:guzzlehttp/|symfony/http-client|psr/|php-http/|nyholm/|kriswallsmith/buzz|rmccue/requests|wordpress/requests|mashape/|kevinrob/|saloonphp/|spatie/guzzle|aws/aws-sdk-php/src/(?:Handler|WrappedHttpHandler|RetryMiddleware|Middleware)|composer/ClassLoader|wp-includes/(?:Requests/|class-wp-http|class-wp-requests|http\.php))~';

    /** The app's lines on the way to a call, the innermost first. Without any, that of a package. */
    public static function lines(): array
    {
        $own = [];
        $guest = null;
        $frames = \debug_backtrace(\DEBUG_BACKTRACE_IGNORE_ARGS, self::MAX_FRAMES);
        foreach ($frames as $i => $frame) {
            if (!isset($frame['file'], $frame['line'])) {
                continue;
            }
            // Code in an eval() has the line of that behind the name.
            $file = \preg_match('~^(.+)\((\d+)\) : (?:eval|runtime-created function)~', $frame['file'], $parts) ? $parts[1] : $frame['file'];
            $line = ['file' => $file, 'line' => (int) ($parts[2] ?? $frame['line'])];
            if (\str_starts_with($file, __DIR__ . \DIRECTORY_SEPARATOR) || \str_starts_with($file, \dirname(__DIR__) . \DIRECTORY_SEPARATOR)) {
                continue;
            }
            $path = \str_replace('\\', '/', $file);
            // WordPress has its own code next to that of the app.
            $isPackage = \preg_match('~^.*/(?:vendor/|(?=wp-(?:includes|admin)/))~', $path, $parts) === 1;
            // A phar, or code that isn't in a file: a closure in a queue of Laravel.
            $isElsewhere = \str_contains($path, '://');
            if ($isPackage || $isElsewhere) {
                if (!$guest && !$isElsewhere && !\preg_match(self::CLIENTS, \substr($path, \strlen($parts[0])))) {
                    $guest = $line + self::name($frames[$i + 1] ?? null);
                }
                continue;
            }
            $own[] = $line + self::name($frames[$i + 1] ?? null);
            if (\count($own) === self::MAX_LINES) {
                break;
            }
        }
        return $own ?: ($guest ? [$guest] : []);
    }

    /** The function that a line is in: `Shop::checkout`. */
    private static function name(?array $frame): array
    {
        $name = $frame['function'] ?? '';
        if ($name === '' || \str_contains($name, '{closure') || \in_array($name, ['include', 'include_once', 'require', 'require_once', 'eval'], true)) {
            return [];
        }
        $class = $frame['class'] ?? '';
        // PHP names a class without a name by its file.
        $class = \str_contains($class, '@anonymous') ? '' : \substr($class, (int) \strrpos("\\$class", '\\'));
        return ['name' => $class === '' ? \substr($name, (int) \strrpos("\\$name", '\\')) : "$class::$name"];
    }
}
