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

    private static ?string $folder = null;
    /** Files that stay as they are, with whether they make us wary. See Agent::$isWary. */
    private static array $plain = [];
    private static string $new = '';

    /** The code that PHP is to get for a file. Null if that is what is in there. */
    public static function code(string $file, bool $isMain = false): ?string
    {
        self::$folder ?? self::open();
        $stat = \stat($file);
        if (!$stat) {
            return null;
        }
        // Whoever writes to a file changes its ctime, whatever it does to the mtime.
        $key = "$stat[ino] $stat[ctime] $stat[mtime] $stat[size] $file";
        if (isset(self::$plain[$key])) {
            Agent::$isWary = Agent::$isWary || self::$plain[$key];
            return null;
        }
        $isOld = \time() - \max($stat['mtime'], $stat['ctime']) > self::TOO_NEW;
        $name = $isOld && self::$folder !== '' ? self::$folder . \DIRECTORY_SEPARATOR . \sha1(($isMain ? '1' : '0') . $key) : '';
        $kept = $name !== '' && \is_file($name) ? \file_get_contents($name) : false;
        if ($kept) {
            Agent::$isWary = Agent::$isWary || $kept[0] === '1';
            return \substr($kept, 1);
        }
        Agent::load('Rewriter');
        $before = Agent::$isWary;
        Agent::$isWary = false;
        $code = Rewriter::file($file, $isMain);
        $isWary = Agent::$isWary;
        Agent::$isWary = $before || $isWary;
        if ($name === '') {
            return $code;
        }
        if ($code === null) {
            self::$plain[$key] = $isWary;
            self::$new .= (int) $isWary . "$key\n";
        } else {
            // Another process may be looking for it right now.
            $part = "$name." . \getmypid();
            if (\file_put_contents($part, (int) $isWary . $code) === \strlen($code) + 1) {
                \rename($part, $name);
            }
        }
        return $code;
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
                self::$plain[\substr($line, 1)] = $line[0] === '1';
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
