<?php
/**
 * The file that `auto_prepend_file` or `auto_append_file` would have without us:
 * one that the command line or a server has set in place of ours, or that of the
 * ini files that PHP has read before ours. An empty string if none.
 */
function _netbridge_theirs($name)
{
    static $found = null;
    $set = (string) ini_get($name);
    if ($set !== '' && dirname((string) realpath($set)) !== __DIR__) {
        return $set === 'none' ? '' : $set;
    }
    if ($found === null) {
        $found = array();
        $files = array_map('trim', explode(',', (string) php_ini_scanned_files()));
        array_unshift($files, (string) php_ini_loaded_file());
        foreach ($files as $file) {
            // The last one counts. Ours is read last, or the setting isn't ours.
            $text = $file === '' || dirname($file) === __DIR__ . DIRECTORY_SEPARATOR . 'ini' ? '' : (string) @file_get_contents($file);
            if (preg_match_all('/^[ \t]*(auto_(?:prepend|append)_file)[ \t]*=[ \t]*("[^"\r\n]*"|\'[^\'\r\n]*\'|[^;\r\n]*)/m', $text, $lines, PREG_SET_ORDER)) {
                foreach ($lines as $line) {
                    $found[$line[1]] = trim($line[2], " \t\"'");
                }
            }
        }
    }
    return isset($found[$name]) && $found[$name] !== 'none' ? $found[$name] : '';
}

/** What to include for it: its calls are to be seen as well. */
function _netbridge_file($name)
{
    $file = _netbridge_theirs($name);
    return class_exists('_NetBridge\Source', false) ? \_NetBridge\Source::path($file, '.', false) : $file;
}
