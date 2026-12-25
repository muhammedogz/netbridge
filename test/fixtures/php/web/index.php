<?php
$origin = getenv('ORIGIN');

function price(string $url): string
{
    $ch = curl_init($url);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    return curl_exec($ch);
}

header('X-Shop: 1');
$path = $_SERVER['REQUEST_URI'];
if ($path === '/none') {
    exit('none');
}
if ($path === '/fatal') {
    price("$origin/json?for=$path");
    nothing();
}
register_shutdown_function(static fn () => print(price("$origin/json?for=$path&at=the-end")));
echo price("$origin/json?for=$path&n=1"), file_get_contents("$origin/terse?for=$path&n=2"), "\n";
echo json_encode([__FILE__, __LINE__, $_SERVER['SCRIPT_FILENAME'], $_SERVER['SCRIPT_NAME'], $_SERVER['PHP_SELF'], getcwd(), get_included_files(), ini_get('error_log'), array_keys($GLOBALS)]), "\n";
echo (new Exception())->getTraceAsString(), "\n";
