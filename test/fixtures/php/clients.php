<?php
/** The clients that most apps use. PHP_VENDOR is the folder that Composer has put them into. */
require \getenv('PHP_VENDOR') . '/autoload.php';

use GuzzleHttp\Client;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Handler\StreamHandler;
use GuzzleHttp\Promise\Utils;
use Symfony\Component\HttpClient\CurlHttpClient;
use Symfony\Component\HttpClient\NativeHttpClient;

$origin = \getenv('ORIGIN');

function symfony($client, string $origin, string $name): array
{
    $out = [];
    $out[] = $client->request('GET', "$origin/json?case=$name")->toArray();
    $out[] = $client->request('POST', "$origin/echo?case=$name", ['json' => ['a' => 'ü']])->getContent();
    $moved = $client->request('GET', "$origin/moved?case=$name");
    $out[] = [$moved->getContent(), $moved->getInfo('redirect_count'), $moved->getInfo('url')];
    $out[] = $client->request('GET', "$origin/nowhere?case=$name")->getStatusCode();
    $both = [$client->request('GET', "$origin/slow-ish?case=$name"), $client->request('GET', "$origin/gzip?case=$name")];
    $out[] = \array_map(static fn ($response) => $response->getContent(), $both);
    $chunks = '';
    foreach ($client->stream($client->request('GET', "$origin/slow?case=$name")) as $chunk) {
        $chunks .= $chunk->getContent();
    }
    $out[] = $chunks;
    try {
        $client->request('GET', "http://127.0.0.1:1/?case=$name")->getContent();
    } catch (\Throwable $error) {
        $out[] = $error::class;
    }
    return $out;
}

$cases = [
    'guzzle' => static function (string $name) use ($origin) {
        $client = new Client(['http_errors' => false]);
        $out = [(string) $client->get("$origin/json?case=$name")->getBody()];
        $out[] = (string) $client->post("$origin/echo?case=$name", ['json' => ['a' => 'ü']])->getBody();
        $out[] = (string) $client->get("$origin/moved?case=$name")->getBody();
        $out[] = (string) $client->get("$origin/gzip?case=$name")->getBody();
        $out[] = $client->get("$origin/nowhere?case=$name")->getStatusCode();
        $stream = $client->get("$origin/slow?case=$name", ['stream' => true])->getBody();
        $out[] = $stream->read(2);
        $out[] = $stream->getContents();
        try {
            $client->get("http://127.0.0.1:1/?case=$name");
        } catch (ConnectException $error) {
            $out[] = \preg_replace('/\d+ ms/', '', $error->getMessage());
        }
        return $out;
    },
    'guzzle_at_once' => static function (string $name) use ($origin) {
        $client = new Client();
        $all = Utils::unwrap([$client->getAsync("$origin/slow-ish?case=$name"), $client->getAsync("$origin/json?case=$name")]);
        return \array_map(static fn ($response) => (string) $response->getBody(), $all);
    },
    'guzzle_with_streams' => static function (string $name) use ($origin) {
        $client = new Client(['handler' => \GuzzleHttp\HandlerStack::create(new StreamHandler())]);
        return [(string) $client->get("$origin/json?case=$name")->getBody(), (string) $client->post("$origin/echo?case=$name", ['body' => 'ü'])->getBody()];
    },
    'symfony' => static fn (string $name) => symfony(new CurlHttpClient(), $origin, $name),
    'symfony_native' => static fn (string $name) => symfony(new NativeHttpClient(), $origin, $name),
];

$only = \array_slice($argv, 1);
foreach ($cases as $name => $case) {
    if (!$only || \in_array($name, $only, true)) {
        echo $name, ' ', \json_encode($case($name), JSON_UNESCAPED_SLASHES), "\n";
    }
}
