// Calls in many ways, each printing what the app gets to see. With a name, only that one runs.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';

final String origin = Platform.environment['ORIGIN']!;
final Uri base = Uri.parse(origin);

Future<String> read(HttpClientResponse response) async => '${response.statusCode} ${response.reasonPhrase} ${await utf8.decodeStream(response)}';

Future<String> fetch(HttpClient client, String path) async {
  final request = await client.getUrl(Uri.parse('$origin$path'));
  return read(await request.close());
}

Future<T> using<T>(Future<T> Function(HttpClient client) act) async {
  final client = HttpClient();
  try {
    return await act(client);
  } finally {
    client.close();
  }
}

Future<String> inIsolate(String url) async {
  final port = ReceivePort();
  await Isolate.spawn((List<Object> args) async {
    // Long enough for what gets into an isolate that runs already.
    await Future<void>.delayed(const Duration(seconds: 2));
    final client = HttpClient();
    final response = await (await client.getUrl(Uri.parse(args[1] as String))).close();
    (args[0] as SendPort).send(await utf8.decodeStream(response));
    client.close();
  }, [port.sendPort, url]);
  return await port.first as String;
}

final Map<String, Future<Object?> Function()> cases = {
  'get': () => using((client) => fetch(client, '/json')),
  'by_host': () => using((client) async => read(await (await client.get(base.host, base.port, '/json?a=1&b=%20#part')).close())),
  'post': () => using((client) async {
        final request = await client.postUrl(Uri.parse('$origin/echo'));
        request.headers.contentType = ContentType('text', 'plain', charset: 'utf-8');
        request.write('ü');
        request.writeAll([1, 2], '-');
        request.writeln();
        request.writeCharCode(33);
        await request.flush();
        request.add([111, 107]);
        await request.addStream(Stream.fromIterable([
          [97],
          [98]
        ]));
        final response = await request.close();
        return '${identical(response, await request.done)} ${request.uri == Uri.parse('$origin/echo')} ${await read(response)}';
      }),
  'gzip': () => using((client) async {
        final response = await (await client.getUrl(Uri.parse('$origin/gzip'))).close();
        return '${response.compressionState} ${response.contentLength} ${await read(response)}';
      }),
  'gzip_as_it_is': () => using((client) async {
        client.autoUncompress = false;
        final response = await (await client.getUrl(Uri.parse('$origin/gzip'))).close();
        return '${response.compressionState} ${utf8.decode(gzip.decode(await response.expand((data) => data).toList()))}';
      }),
  'redirected': () => using((client) async {
        final response = await (await client.getUrl(Uri.parse('$origin/moved'))).close();
        return '${response.redirects.map((one) => one.statusCode)} ${await read(response)}';
      }),
  'by_hand': () => using((client) async {
        final request = await client.getUrl(Uri.parse('$origin/moved'));
        request.followRedirects = false;
        final response = await request.close();
        await response.drain<void>();
        return '${response.isRedirect} ${await read(await response.redirect())}';
      }),
  'password': () => using((client) async {
        client.addCredentials(Uri.parse(origin), 'shop', HttpClientBasicCredentials('me', 'secret'));
        return fetch(client, '/private');
      }),
  'refused': () => using((client) async => client.getUrl(Uri.parse('http://127.0.0.1:1/'))).then((_) => 'no', onError: (Object error) {
        return '${error.runtimeType} ${(error as SocketException).osError?.errorCode}';
      }),
  'closed_by_the_server': () => using((client) => fetch(client, '/boom')).then((_) => 'no', onError: (Object error) => '$error'.replaceAll(origin, '')),
  'given_up': () => using((client) async {
        final response = await (await client.getUrl(Uri.parse('$origin/slow'))).close();
        return utf8.decode(await response.first);
      }),
  'aborted': () => using((client) async {
        final request = await client.getUrl(Uri.parse('$origin/json'));
        request.abort();
        return request.close();
      }).then((_) => 'no', onError: (Object error) => '$error'),
  'paused': () => using((client) async {
        final response = await (await client.getUrl(Uri.parse('$origin/json'))).close();
        final text = StringBuffer();
        final all = Completer<void>();
        late StreamSubscription<List<int>> subscription;
        subscription = response.listen(null, cancelOnError: true);
        subscription.onData((data) {
          text.write(utf8.decode(data));
          subscription.pause(Future<void>.delayed(const Duration(milliseconds: 10)));
        });
        subscription.onDone(all.complete);
        await all.future;
        return '$text ${subscription.isPaused}';
      }),
  'as_future': () => using((client) async {
        final response = await (await client.getUrl(Uri.parse('$origin/json'))).close();
        return response.listen((_) {}).asFuture('done');
      }),
  'big': () => using((client) async {
        final response = await (await client.getUrl(Uri.parse('$origin/big?kb=3000'))).close();
        return response.fold<int>(0, (size, data) => size + data.length);
      }),
  'wrong': () async {
        final client = HttpClient();
        final seen = <Object?>[];
        for (final url in ['ftp://x/', 'http:///x']) {
          try {
            client.getUrl(Uri.parse(url));
          } catch (error) {
            seen.add('$error');
          }
        }
        client.close();
        try {
          client.getUrl(Uri.parse(origin));
        } catch (error) {
          seen.add('$error');
        }
        return seen;
      },
  'at_once': () => using((client) => Future.wait([for (var i = 0; i < 3; i++) fetch(client, '/json')])),
  'web_socket': () async {
    final server = await HttpServer.bind('127.0.0.1', 0);
    server.transform(WebSocketTransformer()).listen((socket) => socket.listen((data) => socket.add('$data!')));
    final socket = await WebSocket.connect('ws://127.0.0.1:${server.port}/');
    socket.add('hi');
    final answer = await socket.first;
    await socket.close();
    await server.close(force: true);
    return answer;
  },
  'isolate': () => inIsolate('$origin/json'),
  'own_overrides': () => HttpOverrides.runZoned(() => using((client) => fetch(client, '/json')), findProxyFromEnvironment: (_, __) => 'DIRECT'),
};

Future<void> main(List<String> args) async {
  print('${Platform.script.pathSegments.last} ${Platform.resolvedExecutable.isNotEmpty} $args');
  for (final name in args.isEmpty ? cases.keys : args) {
    print('$name: ${await cases[name]!()}');
  }
}
