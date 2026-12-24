// The clients that apps use, on top of dart:io.
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:http/http.dart' as http;

final String origin = Platform.environment['ORIGIN']!;

Future<void> main() async {
  final posted = await http.post(Uri.parse('$origin/echo'), body: {'a': 'ü'});
  print('http ${posted.statusCode} ${posted.body}');
  final client = http.Client();
  final request = http.StreamedRequest('POST', Uri.parse('$origin/echo'));
  final sent = client.send(request);
  request.sink.add([111, 110, 101]);
  await request.sink.close();
  print('stream ${await (await sent).stream.bytesToString()}');
  client.close();
  try {
    await http.get(Uri.parse('$origin/boom'));
  } catch (error) {
    print('${error.runtimeType} ${'$error'.replaceAll(origin, '')}');
  }
  final dio = Dio(BaseOptions(baseUrl: origin));
  print('dio ${(await dio.post<Object?>('/echo', data: {'b': 1})).data}');
  print('dio ${(await dio.get<Object?>('/gzip')).data}');
  try {
    await dio.get<Object?>('/nowhere');
  } on DioException catch (error) {
    print('${error.type} ${error.response?.statusCode}');
  }
  dio.close();
}
