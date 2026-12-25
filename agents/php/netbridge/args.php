<?php
/**
 * What the arguments of a function go through, by its name. Each returns what
 * the function is to be called with.
 */
namespace _NetBridge\args;

use _NetBridge\Hooks;

function curl_init(...$args)
{
    return Hooks::args('Curl', 'curl_init', $args);
}

function curl_setopt(...$args)
{
    return Hooks::args('Curl', 'curl_setopt', $args);
}

function curl_setopt_array(...$args)
{
    return Hooks::args('Curl', 'curl_setopt_array', $args);
}

function curl_copy_handle(...$args)
{
    return Hooks::args('Curl', 'curl_copy_handle', $args);
}

function curl_reset(...$args)
{
    return Hooks::args('Curl', 'curl_reset', $args);
}

function curl_exec(...$args)
{
    return Hooks::args('Curl', 'curl_exec', $args);
}

function curl_getinfo(...$args)
{
    return Hooks::args('Curl', 'curl_getinfo', $args);
}

function curl_error(...$args)
{
    return Hooks::args('Curl', 'curl_error', $args);
}

function curl_multi_add_handle(...$args)
{
    return Hooks::args('Curl', 'curl_multi_add_handle', $args);
}

function curl_multi_remove_handle(...$args)
{
    return Hooks::args('Curl', 'curl_multi_remove_handle', $args);
}

// An app may read many files with these, so what isn't a URL goes straight on.

function file_get_contents(...$args)
{
    return Hooks::isUrl($args) ? Hooks::args('Streams', 'file_get_contents', $args) : Hooks::same('file_get_contents', $args);
}

function fopen(...$args)
{
    return Hooks::isUrl($args) ? Hooks::args('Streams', 'fopen', $args) : Hooks::same('fopen', $args);
}

function file(...$args)
{
    return Hooks::isUrl($args) ? Hooks::args('Streams', 'file', $args) : Hooks::same('file', $args);
}

function readfile(...$args)
{
    return Hooks::isUrl($args) ? Hooks::args('Streams', 'readfile', $args) : Hooks::same('readfile', $args);
}

function copy(...$args)
{
    return Hooks::isUrl($args) ? Hooks::args('Streams', 'copy', $args) : Hooks::same('copy', $args);
}

function get_headers(...$args)
{
    return Hooks::isUrl($args) ? Hooks::args('Streams', 'get_headers', $args) : Hooks::same('get_headers', $args);
}

function fread(...$args)
{
    return Hooks::$streams ? Hooks::args('Reads', 'fread', $args) : Hooks::same('fread', $args);
}

function fgets(...$args)
{
    return Hooks::$streams ? Hooks::args('Reads', 'fgets', $args) : Hooks::same('fgets', $args);
}

function fgetc(...$args)
{
    return Hooks::$streams ? Hooks::args('Reads', 'fgetc', $args) : Hooks::same('fgetc', $args);
}

function stream_get_contents(...$args)
{
    return Hooks::$streams ? Hooks::args('Reads', 'stream_get_contents', $args) : Hooks::same('stream_get_contents', $args);
}

function stream_get_line(...$args)
{
    return Hooks::$streams ? Hooks::args('Reads', 'stream_get_line', $args) : Hooks::same('stream_get_line', $args);
}

function stream_copy_to_stream(...$args)
{
    return Hooks::$streams ? Hooks::args('Reads', 'stream_copy_to_stream', $args) : Hooks::same('stream_copy_to_stream', $args);
}

function fpassthru(...$args)
{
    return Hooks::$streams ? Hooks::args('Reads', 'fpassthru', $args) : Hooks::same('fpassthru', $args);
}

function fclose(...$args)
{
    return Hooks::$streams ? Hooks::args('Reads', 'fclose', $args) : Hooks::same('fclose', $args);
}
