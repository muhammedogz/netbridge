<?php
namespace _NetBridge;

/**
 * The connection to the collector: one POST to /ingest that stays open, with a
 * line of JSON for each message. The answer to it is the list of mock rules, and
 * again that list whenever it changes.
 *
 * A PHP that serves a web page starts anew with each request, and so does this.
 * It connects for the first call that a request makes. PHP has no threads that
 * could wait in place of the app, so what a slow collector doesn't take at once
 * is kept for the next message, and in the end there is a limit to how long
 * that takes. If the collector has let one request wait for nothing, the ones
 * after it don't try for a while.
 */
final class Link
{
    /** Seconds that connecting may take. */
    private const PATIENCE = 0.3;
    /** Seconds that a call waits for the first list of rules, and the end of the process for all to be told. */
    private const LONG_PATIENCE = 2.0;
    /** Seconds until the next try, once the collector is gone or doesn't answer. */
    private const RETRY = 10.0;
    /** Bytes that may wait for a slow collector: past it messages go without their bodies, past twice that not at all. */
    private const MAX_UNSENT = 8 << 20;
    /** Bytes that may come before the first list of rules has. Another server at that port may send no end of them. */
    private const MAX_ANSWER = 8 << 20;

    /** Closes the connection when PHP destroys it, see Agent::atEnd(). */
    public static ?AtLast $last = null;

    /** @var resource|null */
    private static $socket = null;
    private static int $pid = 0;
    /** Whether the first list of rules has come. Only the collector sends one, and nobody else is told anything. */
    private static bool $isKnown = false;
    /** The app doesn't wait for the collector any longer than until then. */
    private static float $waitUntil = 0;
    private static float $retryAt = 0;
    private static string $unsent = '';
    private static string $received = '';
    /** How many bytes have come in. */
    private static int $count = 0;
    private static array $rules = [];
    private static bool $hasAnnounced = false;

    public static function send(array $message): void
    {
        if (!self::isConnected() && !self::connect()) {
            return;
        }
        $limit = \min(self::MAX_UNSENT, Agent::room());
        if (\strlen(self::$unsent) > $limit) {
            if (\strlen(self::$unsent) > 2 * $limit) {
                return;
            }
            $message['size'] = \max($message['size'] ?? 0, \intdiv(\strlen($message['body'] ?? '') * 3, 4));
            unset($message['body']);
        }
        // An app may have PHP write numbers with fewer digits than a time has.
        $precision = (int) \ini_get('serialize_precision');
        if (isset($message['ts']) && $precision !== -1 && $precision < 17) {
            $message['ts'] = (int) $message['ts'];
        }
        $line = \json_encode($message, \JSON_UNESCAPED_SLASHES | \JSON_INVALID_UTF8_SUBSTITUTE | \JSON_THROW_ON_ERROR) . "\n";
        self::$unsent .= \dechex(\strlen($line)) . "\r\n$line\r\n";
        if (self::meet(self::left())) {
            self::write(0);
        }
    }

    /** The mock rules as they are now. */
    public static function rules(): array
    {
        if ((self::isConnected() || self::connect()) && self::meet(self::left())) {
            self::read(0);
        }
        return self::$rules;
    }

    private static function now(): float
    {
        return \hrtime(true) / 1e9;
    }

    /** Seconds that the app may still wait for the collector. */
    private static function left(): float
    {
        return \max(0.0, self::$waitUntil - self::now());
    }

    private static function isConnected(): bool
    {
        if (self::$socket && self::$pid !== \getmypid()) {
            // In a process that was forked the connection is the one of its parent.
            self::forget();
            self::$retryAt = 0;
        }
        return self::$socket !== null;
    }

    /** A file that is there for a while after the collector has let a request wait. */
    private static function mark(): string
    {
        $folder = Cache::folder();
        return $folder === '' ? '' : $folder . \DIRECTORY_SEPARATOR . 'late';
    }

    private static function connect(): bool
    {
        if (self::now() < self::$retryAt) {
            return false;
        }
        $mark = self::mark();
        \clearstatcache(true, $mark);
        if ($mark !== '' && \is_file($mark)) {
            if (\time() - (int) \filemtime($mark) < self::RETRY) {
                self::$retryAt = self::now() + 1;
                return false;
            }
            \unlink($mark);
        }
        $port = (int) Agent::setting('port');
        $socket = \stream_socket_client("tcp://127.0.0.1:$port", $code, $text, self::PATIENCE);
        if (!$socket) {
            self::$retryAt = self::now() + self::RETRY;
            return false;
        }
        \stream_set_blocking($socket, false);
        self::$pid = (int) \getmypid();
        self::$socket = $socket;
        self::$waitUntil = self::now() + self::LONG_PATIENCE;
        self::$isKnown = false;
        self::$received = '';
        self::$count = 0;
        $head = [
            'POST /ingest HTTP/1.1',
            "host: 127.0.0.1:$port",
            'content-type: application/x-ndjson',
            'x-netbridge-token: ' . Agent::setting('token'),
            // This request lasts as long as the process does.
            'x-netbridge-live: 1',
            'x-netbridge-agent: php',
            'transfer-encoding: chunked',
            // Once it has taken in the last of it, the collector is to close the connection: close() waits for that.
            'connection: close',
        ];
        self::$unsent = '';
        \fwrite($socket, \implode("\r\n", $head) . "\r\n\r\n");
        return true;
    }

    private static function forget(): void
    {
        if (self::$socket) {
            \fclose(self::$socket);
        }
        self::$socket = null;
        self::$isKnown = false;
        self::$rules = []; // nobody is there who could answer for them
        self::$unsent = '';
        self::$retryAt = self::now() + self::RETRY;
    }

    /** Wait until there is something to read, or room to write. */
    private static function wait(float $seconds, bool $toWrite = false): bool
    {
        $until = self::now() + $seconds;
        do {
            $left = \max(0.0, $until - self::now());
            $read = $toWrite ? null : [self::$socket];
            $write = $toWrite ? [self::$socket] : null;
            $none = null;
            // A signal ends it early.
            if (\stream_select($read, $write, $none, (int) $left, (int) (\fmod($left, 1) * 1e6))) {
                return true;
            }
        } while ($left > 0);
        return false;
    }

    /** Wait for the first list of rules, if it hasn't come yet. */
    private static function meet(float $seconds): bool
    {
        if (self::$isKnown || !self::$socket) {
            return self::$isKnown;
        }
        $until = self::now() + $seconds;
        do {
            if (self::read(\max(0.0, $until - self::now()))) {
                self::$isKnown = true;
                self::announce();
                return true;
            }
        } while (self::$socket && self::now() < $until);
        if (self::$socket && $seconds > 0) {
            $mark = self::mark();
            $mark === '' || \touch($mark);
        }
        return false;
    }

    /** Take in what the collector sent. True if there was a list of rules in it. */
    private static function read(float $seconds): bool
    {
        $found = false;
        while (self::$socket && self::wait($found ? 0 : $seconds)) {
            $data = \fread(self::$socket, 65536);
            if ($data === false || $data === '') {
                if ($data === false || \feof(self::$socket)) {
                    self::forget();
                }
                break;
            }
            $isWrong = self::$count === 0 && \strncmp($data, 'HTTP/1.1 200', \min(12, \strlen($data))) !== 0;
            self::$count += \strlen($data);
            if ($isWrong || (!self::$isKnown && !$found && self::$count > \min(self::MAX_ANSWER, Agent::room()))) {
                self::forget(); // that is not the collector
                return false;
            }
            $lines = \explode("\n", self::$received . $data);
            self::$received = \array_pop($lines);
            foreach ($lines as $line) {
                if (\str_starts_with($line, '[')) {
                    self::$rules = \json_decode($line, true, 512, \JSON_THROW_ON_ERROR);
                    $found = true;
                }
            }
        }
        return $found;
    }

    /** Write what the collector takes, for as long as that may last. */
    private static function write(float $seconds): void
    {
        $until = self::now() + $seconds;
        while (self::$unsent !== '' && self::$socket) {
            if (!self::wait(\max(0.0, $until - self::now()), true)) {
                return;
            }
            $count = \fwrite(self::$socket, self::$unsent);
            if ($count === false) {
                self::forget();
                return;
            }
            if ($count === 0) {
                // PHP says the same of a connection that is gone.
                if (self::now() >= $until) {
                    return;
                }
                continue;
            }
            self::$unsent = \substr(self::$unsent, $count);
        }
    }

    /** The end of the process or of the request. Write what is left, and close without cutting anything off. */
    public static function close(): void
    {
        if (!self::isConnected()) {
            return;
        }
        Reads::end();
        Inbound::end();
        self::$waitUntil = self::$isKnown ? self::now() + self::LONG_PATIENCE : self::$waitUntil;
        if (!self::meet(self::left())) {
            self::forget();
            return;
        }
        self::$unsent .= "0\r\n\r\n";
        self::write(self::left());
        while (self::$socket && self::wait(self::left()) && !\feof(self::$socket)) {
            \fread(self::$socket, 65536);
            if (self::left() <= 0) {
                break;
            }
        }
        self::forget();
    }

    /** For a person at a terminal only: a program that runs this one may read what it prints. */
    private static function announce(): void
    {
        if (self::$hasAnnounced || \PHP_SAPI !== 'cli' || !\defined('STDERR') || Agent::setting('quiet') === '1' || !\stream_isatty(\STDERR)) {
            return;
        }
        self::$hasAnnounced = true;
        \fwrite(\STDERR, '[netbridge] capturing HTTP in pid ' . \getmypid() . " \u{2192} http://localhost:" . Agent::setting('port') . "\n");
    }
}
