<?php

use GuzzleHttp\Client;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\Factory\AppFactory;

require __DIR__ . '/../vendor/autoload.php';

$app = AppFactory::create();
$app->get('/checkout', function (Request $request, Response $response) {
    $client = new Client(['base_uri' => getenv('ORIGIN')]);
    $cart = $client->get('/json?call=first'); // first
    $price = $client->getAsync('/json?call=second'); // second
    $response->getBody()->write("[{$cart->getBody()},{$price->wait()->getBody()}]");
    return $response->withHeader('content-type', 'application/json')->withHeader('x-app', 'shop');
});
$app->run();
