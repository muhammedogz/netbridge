<?php

use WpOrg\Requests\Requests;

add_action('init', function () {
    if ($_SERVER['REQUEST_URI'] !== '/checkout') {
        return;
    }
    $origin = getenv('ORIGIN');
    $cart = wp_remote_get("$origin/json?call=first"); // first
    $price = Requests::request_multiple([['url' => "$origin/json?call=second"]]); // second
    header('x-app: ' . 'shop');
    wp_send_json([json_decode(wp_remote_retrieve_body($cart)), json_decode($price[0]->body)]);
});
