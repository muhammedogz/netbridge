<?php
// PHP fills $_ENV when it first reads code that has it in it. So this is a file of
// its own, for when the app is about to load such code: without any there is no
// $_ENV in $GLOBALS, and that is to stay so.
if (isset($_ENV['NETBRIDGE_TOKEN'])) {
    unset($_ENV['NETBRIDGE_TOKEN']);
    $_ENV = \_NetBridge\Agent::hide($_ENV);
}
