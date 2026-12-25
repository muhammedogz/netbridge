<?php
namespace _NetBridge;

/**
 * Puts functions of ours around calls in the source of the app:
 *
 *     curl_exec($ch)
 *     \_NetBridge\done(\_NetBridge\mark(), curl_exec(...\_NetBridge\args\curl_exec($ch)))
 *
 * PHP still finds the function by its name as it stands there, with its own
 * checks, and warnings and stack traces have the line of the app: nothing here
 * adds a line or takes one away.
 */
final class Rewriter
{
    /** Functions whose arguments we look at, and what they return. See args.php. */
    private const CALLS = [
        'curl_init', 'curl_setopt', 'curl_setopt_array', 'curl_copy_handle', 'curl_reset', 'curl_exec', 'curl_getinfo', 'curl_error',
        'curl_multi_add_handle', 'curl_multi_remove_handle',
        'file_get_contents', 'fopen', 'file', 'readfile', 'copy', 'get_headers',
        'fread', 'fgets', 'fgetc', 'stream_get_contents', 'stream_get_line', 'stream_copy_to_stream', 'fpassthru', 'fclose',
    ];
    /** Those that take a reference, or no arguments of interest. We only see what they return. */
    private const RESULTS = ['curl_multi_info_read', 'get_included_files', 'get_required_files', 'get_defined_functions', 'get_declared_classes'];
    /** Without them the app may have options set that we don't know of. */
    private const SETS = ['curl_init', 'curl_setopt', 'curl_setopt_array', 'curl_copy_handle', 'curl_reset'];
    /** After these PHP has the headers in a variable, up to version 8.3. */
    private const STREAMS = ['file_get_contents', 'fopen', 'file', 'readfile', 'copy', 'get_headers'];
    private const INCLUDES = [\T_INCLUDE => 'path', \T_REQUIRE => 'path', \T_INCLUDE_ONCE => 'path_once', \T_REQUIRE_ONCE => 'path_once'];
    /** Before a name, these say that it isn't a call of that function. */
    private const NOT_CALLS = [\T_FUNCTION, \T_NEW, \T_OBJECT_OPERATOR, \T_NULLSAFE_OBJECT_OPERATOR, \T_DOUBLE_COLON, \T_CONST];
    private const OPENING = ['(' => true, '[' => true, '{' => true, '${' => true, '#[' => true];
    private const CLOSING = [')' => true, ']' => true, '}' => true];
    /** A longer file is mostly data. */
    private const MAX_SIZE = 2 << 20;

    private static ?string $pattern = null;

    /** The code of a file with our functions in it, or null if it has no use for them. */
    public static function file(string $file, bool $isMain = false): ?string
    {
        // A phar has more in it than code, and is read by its positions.
        if (\str_ends_with($file, '.phar')) {
            return null;
        }
        $code = \file_get_contents($file);
        if ($code === false) {
            return null;
        }
        Agent::$hasEnv = \str_contains($code, '$_ENV');
        $changed = self::code($code);
        if ($isMain && $changed !== null && \str_starts_with($changed, '#!')) {
            // PHP leaves out such a line of the script it starts with, but not of an included one.
            $changed = \preg_replace('/^#![^\r\n]*(\r?\n)<\?php(?=\s)/', '<?php$1     ', $changed, 1, $count);
            return $count ? $changed : \preg_replace('/^#![^\r\n]*(?=\r?\n)/', '<?php ?>', $changed);
        }
        return $changed;
    }

    public static function code(string $code): ?string
    {
        self::$pattern ??= '/\b(?:include|require)(?:_once)?\b\s*+(?:[($\'"\\\\]|<<<|\w+\s*+(?:\(|::|\.|\\\\|;))|\b(?:' . \implode('|', \array_merge(self::CALLS, self::RESULTS, ['proc_open', 'new\s++\\\\?SoapClient'])) . ')\s*+\(/i';
        $length = \strlen($code);
        if ($length > self::MAX_SIZE || \preg_match(self::$pattern, $code) !== 1 || \stripos($code, '__halt_compiler') !== false || $length * 40 > Agent::room()) {
            return null;
        }
        $tokens = [];
        foreach (\PhpToken::tokenize($code) as $token) {
            // Text in a string or around the code can look like a bracket.
            if (!$token->isIgnorable() && $token->id !== \T_ENCAPSED_AND_WHITESPACE && $token->id !== \T_INLINE_HTML) {
                $tokens[] = $token;
            }
        }
        /** @var array<int, string> $added what goes in, by its position */
        $added = [];
        [$own, $isInNamespace] = self::ownFunctions($tokens);
        $open = [];
        foreach ($tokens as $i => $token) {
            if (isset(self::OPENING[$token->text])) {
                $open[] = $token->text;
            } elseif (isset(self::CLOSING[$token->text])) {
                \array_pop($open);
            }
            // What looks like a call there is the name of an attribute: `#[File('1M')]`.
            if (\end($open) === '#[') {
                continue;
            }
            if (isset(self::INCLUDES[$token->id])) {
                // Methods, constants and arguments may have such a name too.
                if (!self::isCall($tokens, $i) || \in_array($tokens[$i + 1]->text ?? ';', [';', '=', ',', ')', ':', '}'], true)) {
                    continue;
                }
                $last = self::endOfOperand($tokens, $i + 1);
                if ($last === null) {
                    return null;
                }
                self::add($added, $token->pos + \strlen($token->text), ' \_NetBridge\\' . self::INCLUDES[$token->id] . '(');
                self::add($added, $tokens[$last]->pos + \strlen($tokens[$last]->text), ', __DIR__)', true);
            } elseif ($token->id === \T_NEW && \strcasecmp(\ltrim($tokens[$i + 1]->text ?? '', '\\'), 'SoapClient') === 0 && ($tokens[$i + 2]->text ?? '') === '(' && self::takesCalls($tokens, $i)) {
                $last = self::endOfBrackets($tokens, $i + 2);
                if ($last === null) {
                    return null;
                }
                self::add($added, $token->pos, '(\_NetBridge\soap(' . $tokens[$i + 1]->text . '::class) ?? ');
                self::add($added, $tokens[$last]->pos + 1, ')', true);
            } elseif ($token->id === \T_CONSTANT_ENCAPSED_STRING && \preg_match('/^.\\\\{0,2}curl_(?:init|setopt|setopt_array|copy_handle|reset).$/i', $token->text)) {
                // To ask whether there is such a function calls nothing.
                $asks = \in_array(\strtolower(\ltrim($tokens[$i - 2]->text ?? '', '\\')), ['function_exists', 'is_callable', 'extension_loaded'], true);
                Agent::$isWary = Agent::$isWary || !$asks;
            } elseif (($token->id === \T_STRING || $token->id === \T_NAME_FULLY_QUALIFIED) && ($tokens[$i + 1]->text ?? '') === '(') {
                $name = \strtolower(\ltrim($token->text, '\\'));
                $isGlobal = $token->id !== \T_STRING;
                if (!$isGlobal && isset($own[$name])) {
                    continue;
                }
                if ($name === 'proc_open' && self::isCall($tokens, $i)) {
                    self::addToProcess($added, $tokens, $i + 1);
                    continue;
                }
                $hasArgs = \in_array($name, self::CALLS, true);
                if ((!$hasArgs && !\in_array($name, self::RESULTS, true)) || !self::isCall($tokens, $i)) {
                    continue;
                }
                $last = self::endOfBrackets($tokens, $i + 1);
                if ($last === null) {
                    return null;
                }
                if (self::isPartial($tokens, $i + 1, $last)) {
                    Agent::$isWary = Agent::$isWary || \in_array($name, self::SETS, true);
                    continue;
                }
                $headers = \PHP_VERSION_ID < 80400 && \in_array($name, self::STREAMS, true) ? ', $http_response_header ?? null' : '';
                self::add($added, $token->pos, $hasArgs ? '\_NetBridge\done(\_NetBridge\mark(' . ($isInNamespace && !$isGlobal ? "__NAMESPACE__ . '\\$name'" : '') . '), ' : "\\_NetBridge\\$name(");
                if ($hasArgs) {
                    self::add($added, $tokens[$i + 1]->pos + 1, "...\\_NetBridge\\args\\$name(");
                }
                self::add($added, $tokens[$last]->pos + 1, $hasArgs ? ")$headers)" : ')', true);
            }
        }
        if (!$added) {
            return null;
        }
        \ksort($added);
        $out = '';
        $at = 0;
        foreach ($added as $position => $text) {
            $out .= \substr($code, $at, $position - $at) . $text;
            $at = $position;
        }
        $out .= \substr($code, $at);
        try {
            // If this is wrong about anything, the app is to run as it is.
            \PhpToken::tokenize($out, \TOKEN_PARSE);
            return $out;
        } catch (\ParseError) {
            return null;
        }
    }

    /**
     * Functions that the file has for itself, by their names in lower case: to
     * call one of these without a namespace isn't to call PHP's. And whether
     * the file is in a namespace, where another file may have more of them.
     */
    private static function ownFunctions(array $tokens): array
    {
        $own = [];
        $isInNamespace = false;
        foreach ($tokens as $i => $token) {
            if ($token->id === \T_NAMESPACE) {
                $isInNamespace = true;
            } elseif ($token->id === \T_FUNCTION && !($tokens[$i - 1] ?? $token)->is([\T_PUBLIC, \T_PROTECTED, \T_PRIVATE, \T_STATIC, \T_FINAL, \T_ABSTRACT, \T_USE])) {
                $name = $tokens[$i + 1]->text === '&' ? $tokens[$i + 2] : $tokens[$i + 1];
                $own[\strtolower($name->text)] = true;
            } elseif ($token->id === \T_USE) {
                // `use function A\b, c as d;`, `use function A\{b, c as d};` and `use A\{function b, C};`
                $names = [];
                $isFunction = $isGroup = false;
                for ($j = $i + 1; isset($tokens[$j]) && !\in_array($tokens[$j]->text, [';', '('], true); $j++) {
                    $isFunction = $isFunction || $tokens[$j]->id === \T_FUNCTION;
                    $isGroup = $isGroup || $tokens[$j]->text === '{';
                    if ($tokens[$j]->is([\T_STRING, \T_NAME_QUALIFIED, \T_NAME_FULLY_QUALIFIED])) {
                        $name = \strtolower(\ltrim($tokens[$j]->text, '\\'));
                        // `use function curl_exec;` is PHP's own.
                        if ($isGroup || \str_contains($name, '\\') || $tokens[$j - 1]->id === \T_AS) {
                            $names[] = \substr($name, (int) \strrpos("\\$name", '\\'));
                        }
                    }
                }
                $own += $isFunction ? \array_fill_keys($names, true) : [];
            }
        }
        return [$own, $isInNamespace];
    }

    /** Whether that makes a closure instead of a call: `f(...)`, or `f(?, 1)` since PHP 8.6. */
    private static function isPartial(array $tokens, int $open, int $last): bool
    {
        for ($i = $open + 1, $depth = 0; $i < $last; $i++) {
            $text = $tokens[$i]->text;
            if ($depth === 0 && ($text === '?' || $text === '...') && \in_array($tokens[$i + 1]->text, [',', ')'], true)) {
                return true;
            }
            $depth += isset(self::OPENING[$text]) ? 1 : (isset(self::CLOSING[$text]) ? -1 : 0);
        }
        return false;
    }

    /** proc_open() fills a variable, so its command and its environment are changed where they stand. */
    private static function addToProcess(array &$added, array $tokens, int $open): void
    {
        $last = self::endOfBrackets($tokens, $open);
        if ($last === null || self::isPartial($tokens, $open, $last)) {
            return;
        }
        $starts = [$open + 1];
        for ($i = $open + 1, $depth = 0; $i < $last; $i++) {
            $text = $tokens[$i]->text;
            if ($depth === 0 && ($tokens[$i]->id === \T_ELLIPSIS || ($text === ':' && \in_array($i - 1, $starts, true)))) {
                return;
            }
            $depth += isset(self::OPENING[$text]) ? 1 : (isset(self::CLOSING[$text]) ? -1 : 0);
            if ($depth === 0 && $text === ',') {
                $starts[] = $i + 1;
            }
        }
        foreach ([0 => 'command', 4 => 'environment'] as $which => $name) {
            $start = $starts[$which] ?? $last;
            $end = ($starts[$which + 1] ?? $last + 1) - 2;
            if ($start < $last && $end >= $start) {
                self::add($added, $tokens[$start]->pos, "\\_NetBridge\\$name(");
                self::add($added, $tokens[$end]->pos + \strlen($tokens[$end]->text), ')', true);
            }
        }
    }

    /** `$isEnd`: what closes goes before what was put there already, as that began earlier. */
    private static function add(array &$added, int $position, string $text, bool $isEnd = false): void
    {
        $there = $added[$position] ?? '';
        $added[$position] = $isEnd ? $text . $there : $there . $text;
    }

    /** @param \PhpToken[] $tokens */
    private static function isCall(array $tokens, int $i): bool
    {
        $before = $tokens[$i - 1] ?? null;
        return $before === null || !($before->is(self::NOT_CALLS) || ($before->text === '&' && ($tokens[$i - 2]->id ?? 0) === \T_FUNCTION));
    }

    /**
     * Whether that `new` is in a `return`, or in an assignment that is a statement
     * of its own. In a default, or in a `static $a = new B()`, there can't be a call.
     */
    private static function takesCalls(array $tokens, int $new): bool
    {
        $i = $new - 1;
        if (\in_array($tokens[$i]->text ?? '', ['=', '??='], true)) {
            $i--;
            if (($tokens[$i - 1] ?? null)?->is([\T_OBJECT_OPERATOR, \T_DOUBLE_COLON])) {
                $i -= 2; // `$this->client`, `self::$client`
            }
            if (!($tokens[$i] ?? null)?->is([\T_VARIABLE, \T_STRING, \T_STATIC])) {
                return false;
            }
            $i--;
            if (\in_array($tokens[$i]->text ?? ';', [';', '{', '}'], true)) {
                return true;
            }
        }
        return ($tokens[$i] ?? null)?->id === \T_RETURN;
    }

    /** Where the bracket is closed that opens there. */
    private static function endOfBrackets(array $tokens, int $i): ?int
    {
        for ($depth = 0; isset($tokens[$i]); $i++) {
            $text = $tokens[$i]->text;
            if (isset(self::OPENING[$text])) {
                $depth++;
            } elseif (isset(self::CLOSING[$text]) && --$depth === 0) {
                return $text === ')' ? $i : null;
            }
        }
        return null;
    }

    /** The last token of what an `include` takes, which is all up to the end of the expression. */
    private static function endOfOperand(array $tokens, int $first): ?int
    {
        $questions = 0;
        for ($i = $first, $depth = 0; isset($tokens[$i]); $i++) {
            $text = $tokens[$i]->text;
            if (isset(self::OPENING[$text])) {
                $depth++;
            } elseif (isset(self::CLOSING[$text])) {
                if (--$depth < 0) {
                    break;
                }
            } elseif ($depth === 0) {
                if ($text === '?') {
                    $questions++;
                } elseif ($text === ';' || $text === ',' || ($text === ':' && --$questions < 0) || $tokens[$i]->is([\T_CLOSE_TAG, \T_AS, \T_DOUBLE_ARROW])) {
                    break;
                }
            }
        }
        return $i > $first ? $i - 1 : null;
    }
}
