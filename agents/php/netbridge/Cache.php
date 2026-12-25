<?php
namespace _NetBridge;

/**
 * What Rewriter has made of the files of the app, in a folder that lasts as long
 * as this run of netbridge does. A framework loads hundreds of files for each
 * request, and to go through all of them each time would take longer than the
 * request does.
 */
final class Cache
{
    /** A file that was changed less than this many seconds ago may change again without looking any different. */
    private const TOO_NEW = 2;
    private const MAX_LIST = 8 << 20;
    /** Notes about a file: see Agent::$isWary and Agent::$hasEnv. */
    private const WARY = 1;
    private const ENV = 2;

    private static ?string $folder = null;
    /** Files that stay as they are, with what is to be noted of them. */
    private static array $plain = [];
    private static bool $hasEnv = false;
    private static string $new = '';

    /** The code that PHP is to get for a file. Null if that is what is in there. */
    public static function code(string $file, bool $isMain = false): ?string
    {
        [$notes, $code] = self::find($file, $isMain) ?? [0, null];
        Agent::$isWary = Agent::$isWary || $notes & self::WARY;
        if ($notes & self::ENV && !self::$hasEnv) {
            self::$hasEnv = true;
            require __DIR__ . '/env.php';
        }
        return $code;
    }

    /** What to note about a file, and its code. */
    private static function find(string $file, bool $isMain): ?array
    {
        self::$folder ?? self::open();
        $stat = \stat($file);
        if (!$stat) {
            return null;
        }
        // Whoever writes to a file changes its ctime, whatever it does to the mtime. On Windows it is the time when the file was made.
        $key = "$stat[ino] $stat[ctime] $stat[mtime] $stat[size] $file";
        if (isset(self::$plain[$key])) {
            return [self::$plain[$key], null];
        }
        $isOld = \time() - \max($stat['mtime'], $stat['ctime']) > self::TOO_NEW;
        $name = $isOld && self::$folder !== '' ? self::$folder . \DIRECTORY_SEPARATOR . \sha1(($isMain ? '1' : '0') . $key) : '';
        $kept = $name !== '' && \is_file($name) ? \file_get_contents($name) : false;
        if ($kept) {
            return [(int) $kept[0], \substr($kept, 1)];
        }
        Agent::load('Rewriter');
        $before = Agent::$isWary;
        Agent::$isWary = Agent::$hasEnv = false;
        $code = Rewriter::file($file, $isMain);
        $notes = (Agent::$isWary ? self::WARY : 0) | (Agent::$hasEnv ? self::ENV : 0);
        Agent::$isWary = $before;
        if ($name === '') {
            return [$notes, $code];
        }
        if ($code === null) {
            self::$plain[$key] = $notes;
            self::$new .= "$notes$key\n";
        } else {
            // Another process may be looking for it right now.
            $part = "$name." . \getmypid();
            if (\file_put_contents($part, $notes . $code) === \strlen($code) + 1) {
                \rename($part, $name);
            }
        }
        return [$notes, $code];
    }

    /** The folder, or '' if there can't be one. Nobody else can guess its name. */
    public static function folder(): string
    {
        $folder = Agent::setting('php_cache');
        return $folder !== '' && (\is_dir($folder) || \mkdir($folder, 0700) || \is_dir($folder)) ? $folder : '';
    }

    private static function open(): void
    {
        self::$folder = self::folder();
        $list = self::$folder === '' ? '' : self::list();
        if ($list !== '' && \is_file($list) && \filesize($list) < \min(self::MAX_LIST, Agent::room())) {
            foreach (\explode("\n", (string) \file_get_contents($list), -1) as $line) {
                self::$plain[\substr($line, 1)] = (int) $line[0];
            }
        }
    }

    private static function list(): string
    {
        return self::$folder . \DIRECTORY_SEPARATOR . 'plain';
    }

    /** Keeps what this request has found out. */
    public static function save(): void
    {
        if (self::$new !== '') {
            \file_put_contents(self::list(), self::$new, \FILE_APPEND | \LOCK_EX);
            self::$new = '';
        }
    }
}
