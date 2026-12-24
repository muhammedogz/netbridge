<?php
// PHP runs this before the app's own file. It has to be code that every version
// of PHP can read. No variable is set in here: they would be the app's.
require_once __DIR__ . '/theirs.php';
if (PHP_VERSION_ID >= 80000 && !class_exists('_NetBridge\Agent', false)) {
    require __DIR__ . '/netbridge/start.php';
}
// The setting has room for one file, so ours runs the one that would be there without it.
if (_netbridge_theirs('auto_prepend_file') !== '') {
    require _netbridge_theirs('auto_prepend_file');
}
if (PHP_VERSION_ID >= 80000 && \_NetBridge\Script::take()) {
    // Where the main script can't be replaced: see Script.
    require \_NetBridge\Script::$path;
    if (_netbridge_theirs('auto_append_file') !== '') {
        require _netbridge_theirs('auto_append_file');
    }
    exit;
}
