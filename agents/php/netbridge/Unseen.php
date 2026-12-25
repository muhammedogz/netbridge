<?php
namespace _NetBridge;

/** HTTP clients whose calls netbridge can't see. That the app uses one is all that is told of them. */
final class Unseen
{
    /** Files that a client loads no earlier than for its first call. */
    private const FILES = [
        '/amphp/http-client/src/Request.php' => "Amp's client",
        '/react/http/src/Io/ClientRequestStream.php' => "ReactPHP's client",
        '/grpc/grpc/src/lib/AbstractCall.php' => 'grpc/grpc',
    ];
    private static array $told = [];

    /** Is asked about every file that the app loads. */
    public static function file(string $file): void
    {
        $file = \strtr($file, '\\', '/');
        foreach (self::FILES as $end => $client) {
            if (\str_ends_with($file, $end)) {
                self::tell($client);
            }
        }
    }

    public static function tell(string $client): void
    {
        if (!isset(self::$told[$client])) {
            self::$told[$client] = true;
            Agent::load('Link', 'Call', 'Streams'); // Link has these end what they have, too
            Link::send(['kind' => 'unseen', 'client' => $client]);
        }
    }
}
