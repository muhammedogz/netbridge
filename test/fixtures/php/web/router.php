<?php
declare(strict_types=1);
if (str_ends_with($_SERVER['REQUEST_URI'], '.txt') || str_contains($_SERVER['REQUEST_URI'], 'direct')) {
    return false;
}
echo 'by the router ', $_SERVER['SCRIPT_FILENAME'], ' ', getcwd(), "\n";
require 'index.php';
