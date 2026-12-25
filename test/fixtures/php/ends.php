<?php
/** Ways for a process to end. */
$origin = getenv('ORIGIN');
$get = static fn (string $name) => file_get_contents("$origin/json?$name");
$get('before');

final class Late
{
    public function __construct(private Closure $call)
    {
    }

    public function __destruct()
    {
        echo ($this->call)(), "\n";
    }
}

switch ($argv[1]) {
    case 'by_an_error':
        throw new LogicException('a bug');
    case 'by_exit':
        exit(3);
    case 'by_a_text':
        exit('bye');
    case 'by_a_fatal_error':
        ini_set('memory_limit', '20M');
        str_repeat('x', 50_000_000);
        break;
    case 'with_calls_at_the_end':
        $late = new Late(static fn () => $get('destructor'));
        register_shutdown_function(static function () use ($get) {
            echo $get('shutdown'), "\n";
            register_shutdown_function(static fn () => print($get('last') . "\n"));
        });
        break;
    case 'with_an_open_stream':
        $open = fopen("$origin/slow?open", 'r');
        echo fread($open, 1), "\n";
        break;
    case 'with_a_program':
        passthru(PHP_BINARY . ' ' . escapeshellarg(__FILE__) . ' by_exit', $code);
        echo $code, "\n";
        break;
    case 'with_a_clean_environment':
        // Windows opens no connection without this one.
        $system = PHP_OS_FAMILY === 'Windows' ? ['SystemRoot' => getenv('SystemRoot')] : [];
        $process = proc_open([PHP_BINARY, __FILE__, 'by_exit'], [1 => ['pipe', 'w']], $pipes, null, ['ORIGIN' => $origin] + $system);
        echo stream_get_contents($pipes[1]), proc_close($process), "\n";
        break;
    case 'by_a_signal':
        posix_kill(getmypid(), SIGTERM);
        break;
    case 'with_a_handler':
        pcntl_async_signals(true);
        pcntl_signal(SIGALRM, static fn () => throw new RuntimeException('time is up'));
        pcntl_alarm(1);
        try {
            while (true) {
                $get('again');
                usleep(500); // or the list gets so long that it lets go of the first call
            }
        } catch (RuntimeException $error) {
            echo $error->getMessage(), "\n";
        }
        break;
    case 'with_children':
        $get('parent');
        $child = pcntl_fork();
        if ($child === 0) {
            $get('child');
            exit(4);
        }
        pcntl_waitpid($child, $status);
        echo pcntl_wexitstatus($status), "\n";
        $get('after');
        break;
}
echo "the end\n";
