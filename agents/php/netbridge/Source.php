<?php
namespace _NetBridge;

/**
 * The files of the app as PHP gets to read them. PHP can't change functions
 * such as curl_exec(), so the calls in the source go through functions of ours:
 * see Rewriter. Every `include` in there asks path() what to load.
 *
 * A file without any such call is loaded as ever, and opcache may keep it. One
 * that was changed comes from a stream of ours, which opcache keeps nothing of:
 * a run without netbridge must never get it. PHP knows the file by its real
 * name all the same, as stream_open() tells it that.
 */
final class Source
{
    public const SCHEME = 'netbridge-php';

    /** What was changed and is about to be read, by its real path. */
    private static array $ready = [];
    /** Paths that were given out. */
    private static array $known = [];
    /** @var resource|null */
    public $context;
    private string $code = '';
    private int $at = 0;

    /** What to include in place of a path. `$folder`: that of the file it stands in. */
    public static function path(mixed $path, string $folder, bool $once): mixed
    {
        // For anything unusual PHP is to say what it thinks of it.
        if (!Agent::$isOn || !\is_string($path) || $path === '' || \str_contains($path, '://') || \str_contains($path, "\0")) {
            return $path;
        }
        return Agent::quiet(static function () use ($path, $folder, $once) {
            Script::releaseCache();
            $file = self::find($path, $folder);
            if ($file === null) {
                return $path;
            }
            if ($once && isset(self::$known[$file])) {
                return $file;
            }
            Unseen::file($file);
            // A tool such as php-vcr has its own way to read files, and changes what is in them.
            if (!self::isPlain($file)) {
                return $path;
            }
            $code = Cache::code($file);
            if ($code === null) {
                // By its own path, as PHP would look next to our file for `require 'config.php'`.
                return $path[0] === '/' || $path[0] === '.' ? $path : $file;
            }
            return self::ready($file, $code);
        }, $path);
    }

    /** The path to include for a file to have that code. */
    public static function ready(string $file, string $code): string
    {
        self::$known[$file] = true;
        self::$ready[$file] = $code;
        return self::SCHEME . '://' . $file;
    }

    /** Whether PHP itself opens files, and nothing that the app has put in its place. */
    public static function isPlain(string $file): bool
    {
        $stream = \fopen($file, 'r');
        $is = $stream && \stream_get_meta_data($stream)['wrapper_type'] === 'plainfile';
        $stream && \fclose($stream);
        return $is;
    }

    /** The file that PHP would include. */
    private static function find(string $path, string $folder): ?string
    {
        $file = \stream_resolve_include_path($path);
        // In the end PHP looks into the folder of the file that is running. That is ours by now.
        if ($file === false || \dirname($file) === __DIR__) {
            $file = \preg_match('~^(?:\.{0,2}[/\\\\]|[a-z]:)~i', $path) ? false : \realpath("$folder/$path");
        }
        return $file !== false && \is_file($file) ? $file : null;
    }

    public function stream_open(string $path, string $mode, int $options, ?string &$opened): bool
    {
        $file = \substr($path, \strlen(self::SCHEME) + 3);
        if (!isset(self::$ready[$file])) {
            return false;
        }
        $this->code = self::$ready[$file];
        unset(self::$ready[$file]);
        $opened = $file;
        return true;
    }

    public function stream_read(int $count): string
    {
        $part = \substr($this->code, $this->at, $count);
        $this->at += \strlen($part);
        return $part;
    }

    public function stream_eof(): bool
    {
        return $this->at >= \strlen($this->code);
    }

    public function stream_stat(): array
    {
        return self::stat(\strlen($this->code));
    }

    public function url_stat(string $path, int $flags): array|false
    {
        $file = \substr($path, \strlen(self::SCHEME) + 3);
        return isset(self::$ready[$file]) ? self::stat(\strlen(self::$ready[$file])) : false;
    }

    public function stream_set_option(int $option, int $one, ?int $two): bool
    {
        return false;
    }

    /** Without a time, or opcache would take it for a file it can keep. */
    public static function stat(int $size): array
    {
        return ['mode' => 0100444, 'size' => $size, 'mtime' => 0];
    }
}
