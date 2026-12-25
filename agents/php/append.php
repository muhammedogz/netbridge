<?php
// PHP runs this after the app's own file. Script::take() may have put that in
// place of this one. If PHP reads this all the same, the app is still to run.
require_once __DIR__ . '/theirs.php';
if (_netbridge_can() && class_exists('_NetBridge\Script', false) && \_NetBridge\Script::isWaiting()) {
    require \_NetBridge\Script::$path;
}
if (_netbridge_theirs('auto_append_file') !== '') {
    require _netbridge_file('auto_append_file');
}
