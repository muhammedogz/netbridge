<?php

use Illuminate\Http\Client\Pool;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Route;

Route::get('/checkout', function () {
    $origin = env('ORIGIN');
    $cart = Http::get("$origin/json?call=first")->json(); // first
    // The pool sends them, so its line is the one of all that are in there.
    [$price] = Http::pool(fn (Pool $pool) => [$pool->get("$origin/json?call=second")]); // second

    return response()->json([$cart, $price->json()])->header('x-app', 'shop');
})->withoutMiddleware('web'); // the cookie of a session is another one each time
