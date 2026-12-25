// A server that makes calls for its requests.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

final String origin = Platform.environment['ORIGIN']!;
final HttpClient client = HttpClient();

Future<String> fetch(String path) async {
  final response = await (await client.getUrl(Uri.parse('$origin$path'))).close();
  return utf8.decodeStream(response);
}

Future<void> handle(HttpRequest request) async {
  final response = request.response;
  if (request.uri.path == '/boom') throw StateError('boom');
  if (request.uri.path != '/quiet') {
    final first = await fetch('/json?for=${request.uri.path}');
    await Future<void>.delayed(const Duration(milliseconds: 20));
    response.write(first + await fetch('/echo?for=${request.uri.path}'));
  }
  await response.close();
}

Future<void> main() async {
  final server = await HttpServer.bind('127.0.0.1', int.parse(Platform.environment['PORT'] ?? '0'));
  runZonedGuarded(() => server.listen(handle), (error, _) => print('error: $error'));
  print('listening on ${server.port}');
  await ProcessSignal.sigint.watch().first;
  print('bye');
  exit(0);
}
