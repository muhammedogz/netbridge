<?php
namespace _NetBridge;

/**
 * The main script, which no `include` of ours leads to. PHP opens it by itself,
 * and there are two ways to give it other code:
 *
 * - `php -S` opens it after the auto_prepend_file. For that one time this class
 *   takes the place of the wrapper that PHP opens files with.
 * - `php script.php` has it open already, but has read nothing. So we move to its
 *   end, and to PHP it is empty. Then the auto_append_file is opened, in the way
 *   described above, and that is the script. It runs just like it would have
 *   before: by its name, at the top of the stack.
 *
 * php-fpm has it open too, but lets nobody get at that. There we include it.
 */
final class Script
{
    /** What to include where neither of them works. The stack has one more line then. */
    public static string $path = '';
    /** The file, and its code, until PHP has read it. */
    private static string $file = '';
    private static ?string $code = null;
    /** What the setting for that was. */
    private static ?string $age = null;

    /** @var resource|null */
    public $context;
    private string $text = '';
    private int $at = 0;
    /** @var resource|null what the app gets if it opens a file and not PHP a script */
    private $real;

    /** Returns true if the caller is to include $path. */
    public static function take(): bool
    {
        return Agent::$isOn && Agent::quiet(static function () {
            // The auto_prepend_file of the app may have seen to that. Ours would end it.
            if (!Source::isPlain(__FILE__)) {
                return false;
            }
            if (\PHP_SAPI === 'cli-server') {
                self::holdCache() && self::cover();
                return false;
            }
            $first = \get_included_files()[0] ?? '';
            // The first one is ours if php-fpm has opened the script, or if it comes from stdin and has no file.
            if (\dirname($first) === \dirname(__DIR__)) {
                $first = \PHP_SAPI === 'cli' ? '' : (string) \realpath((string) ($_SERVER['SCRIPT_FILENAME'] ?? ''));
            }
            $code = $first !== '' && \is_file($first) ? Cache::code($first, true) : null;
            if ($code === null) {
                return false;
            }
            self::$file = $first;
            // How PHP opens the script is its own affair, so this is only for versions that were tried.
            // The auto_append_file of the app has to run after the script, and only if that gets to its end.
            // And PHP has to open ours next, which it doesn't if the variable for that got lost.
            $canSkip = \PHP_SAPI === 'cli' && \PHP_VERSION_ID < 80700 && \PHP_OS_FAMILY !== 'Windows' && _netbridge_theirs('auto_append_file') === ''
                && \realpath((string) \ini_get('auto_append_file')) === \dirname(__DIR__) . '/append.php'
                // The app can put its script into opcache by itself. PHP wouldn't see that it is empty now, and it would run twice.
                && !(\function_exists('opcache_is_script_cached') && \opcache_is_script_cached($first));
            // Of an empty script opcache must not keep anything either.
            if ($canSkip && self::holdCache() && self::skipToEnd($first)) {
                self::$code = $code;
                self::cover();
                return false;
            }
            self::$path = Source::ready($first, $code);
            return true;
        }, false);
    }

    /** The router script that router.php stands in for. */
    public static function router(): string
    {
        $file = Agent::setting('php_router');
        return Agent::$isOn ? Source::path($file, '', false) : $file;
    }

    private static function cover(): void
    {
        \stream_wrapper_unregister('file') && \stream_wrapper_register('file', self::class);
    }

    private static function uncover(): void
    {
        Agent::quiet(static fn () => \stream_wrapper_restore('file'));
    }

    /**
     * Have opcache keep nothing of what it compiles next. It knows the script by
     * its real path, and would hand our code to whoever asks for it, with a
     * cache on disk also without netbridge. So to opcache every file is too new
     * to be kept, until the script includes one.
     */
    private static function holdCache(): bool
    {
        $setting = \PHP_SAPI === 'cli' ? 'opcache.enable_cli' : 'opcache.enable';
        if (!\function_exists('opcache_get_status') || !\filter_var(\ini_get($setting), \FILTER_VALIDATE_BOOL)) {
            return true;
        }
        if (\PHP_SAPI !== 'cli' && (string) \ini_get('opcache.file_cache') === '') {
            $age = \ini_get('opcache.file_update_protection');
            // More seconds than any file is old. On Windows they mustn't go back past 1970, or opcache takes every file for an old one.
            $more = \PHP_OS_FAMILY === 'Windows' ? (string) (\time() - 60) : '2000000000';
            if (\ini_set('opcache.file_update_protection', $more) !== false && \ini_get('opcache.file_update_protection') === $more) {
                self::$age = $age;
                return true;
            }
        }
        \ini_set('opcache.enable', '0');
        return !\filter_var(\ini_get('opcache.enable'), \FILTER_VALIDATE_BOOL);
    }

    /** The script has been compiled: opcache may go on. */
    public static function releaseCache(): void
    {
        if (self::$age !== null) {
            \ini_set('opcache.file_update_protection', self::$age);
            self::$age = null;
        }
    }

    /** Move the file that PHP has open to its end. The number for it is another one, but the position is the same. */
    private static function skipToEnd(string $file): bool
    {
        $folder = \is_dir('/proc/self/fd') ? '/proc/self/fd' : '/dev/fd';
        $wanted = \stat($file);
        $found = [];
        foreach (\scandir($folder) ?: [] as $number) {
            if ((int) $number < 3) {
                continue;
            }
            $stream = \fopen("php://fd/$number", 'r');
            $is = $stream ? \fstat($stream) : false;
            if ($is && $is['ino'] === $wanted['ino'] && $is['dev'] === $wanted['dev'] && \ftell($stream) === 0) {
                $found[] = $number;
            }
            // Or the next number in the list may turn out to be this one.
            $stream && \fclose($stream);
        }
        // With more than one there is no telling which it is.
        if (\count($found) !== 1 || $wanted['size'] === 0) {
            return false;
        }
        $stream = \fopen("php://fd/$found[0]", 'r');
        return \fseek($stream, 0, \SEEK_END) === 0 && \fclose($stream);
    }

    public static function isWaiting(): bool
    {
        if (self::$code === null) {
            return false;
        }
        self::uncover();
        self::$path = Source::ready(self::$file, self::$code);
        self::$code = null;
        return true;
    }

    // From here on it is what PHP asks a wrapper for files. Whatever comes first ends that.

    public function stream_open(string $path, string $mode, int $options, ?string &$opened): bool
    {
        self::uncover();
        [$file, $code] = Agent::quiet(static function () use ($path) {
            if (self::$code !== null) {
                return \basename($path) === 'append.php' && \dirname($path) === \dirname(__DIR__) ? [self::$file, self::$code] : null;
            }
            $file = \realpath($path);
            if ($file === \dirname(__DIR__) . \DIRECTORY_SEPARATOR . 'router.php') {
                $file = \realpath(Agent::setting('php_router'));
                // This one can't stay as it is.
                return [$file, Cache::code($file, true) ?? \file_get_contents($file)];
            }
            return $file === false ? null : [$file, Cache::code($file, true)];
        }) ?? [null, null];
        if ($code !== null) {
            self::$code = null;
            $this->text = $code;
            $opened = $file;
            return true;
        }
        $this->real = $this->context ? \fopen($path, $mode, false, $this->context) : \fopen($path, $mode);
        if ($this->real && $file !== null) {
            $opened = $file;
        }
        return (bool) $this->real;
    }

    public function stream_read(int $count): string|false
    {
        if ($this->real) {
            return \fread($this->real, $count);
        }
        $part = \substr($this->text, $this->at, $count);
        $this->at += \strlen($part);
        return $part;
    }

    public function stream_eof(): bool
    {
        return $this->real ? \feof($this->real) : $this->at >= \strlen($this->text);
    }

    public function stream_stat(): array|false
    {
        return $this->real ? \fstat($this->real) : Source::stat(\strlen($this->text));
    }

    public function stream_write(string $data): int
    {
        return (int) \fwrite($this->real, $data);
    }

    public function stream_seek(int $offset, int $whence): bool
    {
        return $this->real && \fseek($this->real, $offset, $whence) === 0;
    }

    public function stream_tell(): int
    {
        return $this->real ? (int) \ftell($this->real) : $this->at;
    }

    public function stream_flush(): bool
    {
        return $this->real && \fflush($this->real);
    }

    public function stream_lock(int $operation): bool
    {
        return $this->real && \flock($this->real, $operation);
    }

    public function stream_truncate(int $size): bool
    {
        return $this->real && \ftruncate($this->real, $size);
    }

    /** @return resource|false */
    public function stream_cast(int $as)
    {
        return $this->real ?: false;
    }

    public function stream_set_option(int $option, int $one, ?int $two): bool
    {
        return false;
    }

    /** @var resource|null */
    private $folder;

    public function dir_opendir(string $path, int $options): bool
    {
        self::uncover();
        $this->folder = \opendir($path) ?: null;
        return $this->folder !== null;
    }

    public function dir_readdir(): string|false
    {
        return \readdir($this->folder);
    }

    public function dir_rewinddir(): bool
    {
        \rewinddir($this->folder);
        return true;
    }

    public function dir_closedir(): bool
    {
        \closedir($this->folder);
        return true;
    }

    public function mkdir(string $path, int $mode, int $options): bool
    {
        self::uncover();
        return \mkdir($path, $mode, (bool) ($options & \STREAM_MKDIR_RECURSIVE));
    }

    public function rmdir(string $path, int $options): bool
    {
        self::uncover();
        return \rmdir($path);
    }

    public function rename(string $from, string $to): bool
    {
        self::uncover();
        return \rename($from, $to);
    }

    public function unlink(string $path): bool
    {
        self::uncover();
        return \unlink($path);
    }

    public function stream_metadata(string $path, int $option, mixed $value): bool
    {
        self::uncover();
        return match ($option) {
            \STREAM_META_TOUCH => \touch($path, ...$value),
            \STREAM_META_OWNER, \STREAM_META_OWNER_NAME => \chown($path, $value),
            \STREAM_META_GROUP, \STREAM_META_GROUP_NAME => \chgrp($path, $value),
            \STREAM_META_ACCESS => \chmod($path, $value),
            default => false,
        };
    }

    public function url_stat(string $path, int $flags): array|false
    {
        self::uncover();
        return $flags & \STREAM_URL_STAT_QUIET && !\file_exists($path) ? false : ($flags & \STREAM_URL_STAT_LINK ? \lstat($path) : \stat($path));
    }
}
