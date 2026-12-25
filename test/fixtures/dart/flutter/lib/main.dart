import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/widgets.dart';
import 'package:http/http.dart' as http;

const String origin = String.fromEnvironment('ORIGIN');

Future<void> load() async {
  final first = await http.get(Uri.parse('$origin/json'));
  final second = await Dio().get<String>('$origin/slow-ish');
  debugPrint('SAW ${first.statusCode} ${first.body} ${second.data}');
}

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  load();
  Timer.periodic(const Duration(seconds: 2), (_) => load());
  runApp(const Center(child: Text('hi', textDirection: TextDirection.ltr)));
}
