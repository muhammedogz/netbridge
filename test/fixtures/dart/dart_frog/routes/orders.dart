import 'dart:io';

import 'package:dart_frog/dart_frog.dart';
import 'package:dio/dio.dart' as dio;
import 'package:http/http.dart' as http;

Future<Response> onRequest(RequestContext context) async {
  final origin = Platform.environment['ORIGIN'];
  final first = await http.get(Uri.parse('$origin/json'));
  final second = await dio.Dio().get<String>('$origin/slow-ish');
  return Response(body: '${first.body} ${second.data}', headers: {'x-ours': 'yes'});
}
