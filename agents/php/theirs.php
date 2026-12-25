<?php
/** Whether PHP has all of these functions. A php.ini may have some turned off. */
function _netbridge_has($names)
{
    try {
        foreach (explode(' ', $names) as $name) {
            if (!function_exists($name)) {
                return false;
            }
        }
        return true;
    } catch (Throwable $error) {
        return false; // it is one of the two in here
    }
}

/** Whether there is all that our files need where nothing would catch an error. If not, they do nothing. */
function _netbridge_can()
{
    static $can = null;
    if ($can === null) {
        $can = PHP_VERSION_ID >= 80000 && _netbridge_has('array_diff_key array_filter array_key_exists array_key_last array_values basename class_exists debug_backtrace'
            . ' dirname error_log feof file_exists fopen fread fstat get_cfg_var getenv is_array is_string lstat preg_last_error preg_match'
            . ' register_shutdown_function restore_error_handler set_error_handler stat str_contains str_repeat str_starts_with stream_select stream_socket_client'
            . ' stream_wrapper_register stream_wrapper_restore stream_wrapper_unregister strlen strncasecmp strtoupper substr');
    }
    return $can;
}

/**
 * The file that `auto_prepend_file` or `auto_append_file` would have without us:
 * one that the command line or a server has set in place of ours, or that of the
 * ini files that PHP has read before ours. An empty string if none.
 */
function _netbridge_theirs($name)
{
    static $found = null;
    if ($found === null && !_netbridge_has('array_map array_unshift basename class_exists dirname file_get_contents ini_get php_ini_loaded_file php_ini_scanned_files preg_match_all realpath trim')) {
        return '';
    }
    $set = (string) ini_get($name);
    if ($set !== '' && dirname((string) realpath($set)) !== __DIR__) {
        return $set === 'none' ? '' : $set;
    }
    if ($found === null) {
        $found = array();
        $files = array_map('trim', explode(',', (string) php_ini_scanned_files()));
        array_unshift($files, (string) php_ini_loaded_file());
        foreach ($files as $file) {
            // The last one counts. Ours is read last, or the setting isn't ours. Its folder may
            // be written in another way than __DIR__ is, such as C:\Users\RUNNER~1.
            $text = $file === '' || basename($file) === 'netbridge.ini' ? '' : (string) @file_get_contents($file);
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
