<?php
/** The functions that Rewriter puts into the code of the app. */
namespace _NetBridge;

require __DIR__ . '/args.php';

/**
 * A call that is about to be made. Only the expression that Rewriter has put
 * around it holds this object. So if it goes before the function has returned,
 * that has thrown an exception.
 */
final class Pending
{
    /** Gets what the function returned. Returns null to leave it, or a list with what the app gets instead. */
    public ?\Closure $after = null;
    /** Is called instead if there was an exception. */
    public ?\Closure $thrown = null;
    private bool $isDone = false;
    /** The one that this one is among the arguments of, or was made by. */
    private ?\WeakReference $outer;

    /** `$isOwn`: the app has a function of that name in the namespace of the call, so PHP calls that one. */
    public function __construct(public bool $isOwn = false)
    {
        $this->outer = Hooks::$pending;
        Hooks::$pending = \WeakReference::create($this);
    }

    public function done(): void
    {
        $this->isDone = true;
        Hooks::$pending = $this->outer;
    }

    public function __destruct()
    {
        if (!$this->isDone) {
            $this->done();
            $this->thrown && Agent::quiet($this->thrown);
        }
    }
}

final class Hooks
{
    /** The innermost. */
    public static ?\WeakReference $pending = null;
    /** Open responses that the app reads from a stream, by the number of that. */
    public static array $streams = [];

    public static function isUrl(array $args): bool
    {
        $url = $args[0] ?? $args['filename'] ?? $args['from'] ?? $args['url'] ?? null;
        return \is_string($url) && (\strncasecmp($url, 'http://', 7) === 0 || \strncasecmp($url, 'https://', 8) === 0);
    }

    /** The same arguments. PHP 8.0 can't pass on those with a name. */
    public static function same(string $function, array $args): array
    {
        return \PHP_VERSION_ID >= 80100 || !\is_string(\array_key_last($args)) ? $args : self::inOrder($function, $args);
    }

    public static function args(string $class, string $function, array $args): array
    {
        $call = self::$pending?->get();
        $changed = $call && !$call->isOwn ? Agent::quiet(static function () use ($class, $function, $args, $call) {
            Agent::load('Link', 'Mocks', 'Stack', 'Call', 'Curl', 'Streams');
            return (__NAMESPACE__ . "\\$class")::before($function, self::inOrder($function, $args), $call);
        }) : null;
        return $changed ?? self::same($function, $args);
    }

    /** With those that have a name in the place where they belong. */
    private static function inOrder(string $function, array $args): array
    {
        $named = \array_filter($args, 'is_string', \ARRAY_FILTER_USE_KEY);
        if (!$named) {
            return $args;
        }
        $out = \array_diff_key($args, $named);
        foreach ((new \ReflectionFunction($function))->getParameters() as $i => $parameter) {
            $name = $parameter->getName();
            if (\array_key_exists($name, $named)) {
                $out[$i] = $named[$name];
                unset($named[$name]);
            } elseif ($named && !\array_key_exists($i, $out)) {
                if (!$parameter->isDefaultValueAvailable()) {
                    return $args; // PHP says what is missing
                }
                $out[$i] = $parameter->getDefaultValue();
            }
        }
        return $named ? $args : $out;
    }
}

/** `$name`: that of the function in the namespace of the call, if it is in one. */
function mark(string $name = ''): Pending
{
    return new Pending($name !== '' && $name[0] !== '\\' && \function_exists($name));
}

function done(Pending $call, mixed $result, ?array $headers = null): mixed
{
    $call->done();
    if (!$call->after) {
        return $result;
    }
    $changed = Agent::quiet(static fn () => ($call->after)($result, $headers));
    return \is_array($changed) ? $changed[0] : $result;
}

function path(mixed $path, string $folder): mixed
{
    return Source::path($path, $folder, false);
}

function path_once(mixed $path, string $folder): mixed
{
    return Source::path($path, $folder, true);
}

/** Stands before a `new SoapClient(...)`, and says nothing if that is a class of the app's. */
function soap(string $class): mixed
{
    if (\strcasecmp($class, 'SoapClient') === 0) {
        Agent::quiet(static fn () => Unseen::tell('SoapClient'));
    }
    return null;
}

function curl_multi_info_read(mixed $result): mixed
{
    if (\is_array($result) && \class_exists(Curl::class, false)) {
        Agent::quiet(static fn () => Curl::told($result));
    }
    return $result;
}

/** Without those of ours. */
function get_defined_functions(mixed $names): mixed
{
    if (\is_array($names['user'] ?? null)) {
        $names['user'] = \array_values(\array_filter($names['user'], static fn (string $name) => \strncasecmp($name, '_netbridge', 10) !== 0));
    }
    return $names;
}

function get_declared_classes(mixed $names): mixed
{
    return \is_array($names) ? \array_values(\array_filter($names, static fn (string $name) => !\str_starts_with($name, '_NetBridge\\'))) : $names;
}

function get_included_files(array $files): array
{
    $ours = \dirname(__DIR__) . \DIRECTORY_SEPARATOR;
    return \array_values(\array_filter($files, static fn (string $file) => !\str_starts_with($file, $ours)));
}

function get_required_files(array $files): array
{
    return get_included_files($files);
}

function command(mixed $command): mixed
{
    return Agent::quiet(static function () use ($command) {
        Agent::load('Processes');
        return Processes::command($command);
    }, $command);
}

function environment(mixed $env): mixed
{
    return Agent::quiet(static fn () => Processes::environment($env), $env);
}
