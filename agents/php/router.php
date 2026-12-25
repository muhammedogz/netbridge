<?php
// Stands in for the router script of `php -S`: up to version 8.3 PHP runs no
// auto_prepend_file before that one. The real one is in the variable.
require_once __DIR__ . '/theirs.php';
if (_netbridge_can() && !class_exists('_NetBridge\Agent', false)) {
    require __DIR__ . '/netbridge/start.php';
}
// Its answer counts: `false` has the server look for a file by itself.
return require _netbridge_can() ? \_NetBridge\Script::router() : getenv('NETBRIDGE_PHP_ROUTER');
