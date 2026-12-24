import 'dart:io';

import 'package:dio/dio.dart' as dio;
import 'package:http/http.dart' as http;
import 'package:shelf/shelf.dart';
import 'package:shelf/shelf_io.dart' as io;
import 'package:shelf_router/shelf_router.dart';

final String origin = Platform.environment['ORIGIN']!;
final dio.Dio client = dio.Dio();

Future<Response> orders(Request request) async {
  final first = await http.get(Uri.parse('$origin/json'));
  final second = await client.get<String>('$origin/slow-ish');
  return Response.ok('${first.body} ${second.data}', headers: {'x-ours': 'yes'});
}

Future<void> main() async {
  final app = Router()..get('/orders', orders);
  final handler = const Pipeline().addMiddleware(logRequests(logger: (_, __) {})).addHandler(app.call);
  await io.serve(handler, '127.0.0.1', int.parse(Platform.environment['PORT']!));
}
