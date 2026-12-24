<?php

namespace App\Controller;

use Symfony\Component\HttpClient\NativeHttpClient;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

class Native
{
    /** The one for a PHP without the curl extension. */
    #[Route('/native')]
    public function native(): Response
    {
        $client = new NativeHttpClient();
        $origin = $_SERVER['ORIGIN'];
        // It sends a request once somebody asks for the answer.
        $cart = $client->request('GET', "$origin/json?call=first")->toArray(); // first
        $price = $client->request('GET', "$origin/json?call=second")->toArray(); // second

        return new JsonResponse([$cart, $price], 200, ['x-app' => 'shop']);
    }
}
