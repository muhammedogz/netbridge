<?php
/**
 * The file that `auto_prepend_file` or `auto_append_file` would have without us,
 * from the ini files that PHP has read before ours. An empty string if none.
 */
function _netbridge_theirs($name)
{
    static $found = null;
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
