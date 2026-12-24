<?php

namespace App\Controller;

use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;
use Symfony\Contracts\HttpClient\HttpClientInterface;

class Checkout
{
    #[Route('/checkout')]
    public function checkout(HttpClientInterface $client): Response
    {
        $origin = $_SERVER['ORIGIN'];
        // Both are under way before the first one is waited for.
        $cart = $client->request('GET', "$origin/json?call=first"); // first
        $price = $client->request('GET', "$origin/json?call=second"); // second

        return new JsonResponse([$cart->toArray(), $price->toArray()], 200, ['x-app' => 'shop']);
    }
}
