// The way in for `flutter run`. netbridge has Flutter start a file that calls
// start() and then the main() of the app. See src/flutter.ts.
//
// The app is on a phone, from where it can't reach the collector. What it can
// be reached by is the VM service, which Flutter forwards to this machine. So
// netbridge fetches the messages through that, and hands in the mock rules.
import 'dart:async';
import 'dart:convert';
import 'dart:developer';
import 'dart:io';

import 'netbridge.dart';

/// Characters to keep for a netbridge that doesn't fetch them.
const int _maxKept = 16 * 1024 * 1024;

/// The app stays on the phone, and can be opened there without netbridge. Then
/// nobody comes for the messages, and it stops to keep them.
const Duration _wait = Duration(minutes: 1);

/// For this long after netbridge was last there the rules still hold.
const double _ruleMs = 10000;

class _Service implements Link {
  _Service(this.bodyLimit) {
    registerExtension('ext.netbridge.pull', _pull);
    registerExtension('ext.netbridge.rules', _setRules);
    Timer(_wait, () {
      if (_seenAt == null) _forget();
    });
  }

  @override
  final int bodyLimit;
  @override
  int get port => 0;

  List<String> _kept = [];
  int _size = 0;
  bool _isOver = false;
  double? _seenAt;
  List<Object?> _rules = const [];
  Future<HttpServer>? _server;

  void _forget() {
    _isOver = true;
    _kept = [];
    _size = 0;
  }

  @override
  void send(Map<String, Object?> message) {
    if (_isOver) return;
    final line = jsonEncode(message);
    if (_size + line.length > _maxKept) return _forget();
    _kept.add(line);
    _size += line.length;
    if (_kept.length == 1) postEvent('netbridge.more', const {});
  }

  Future<ServiceExtensionResponse> _pull(String method, Map<String, String> parameters) async {
    _isOver = false;
    _seenAt = now();
    final lines = _kept;
    _kept = [];
    _size = 0;
    return ServiceExtensionResponse.result(jsonEncode({'lines': lines}));
  }

  Future<ServiceExtensionResponse> _setRules(String method, Map<String, String> parameters) async {
    quiet(() => _rules = jsonDecode(parameters['rules']!) as List<Object?>);
    return ServiceExtensionResponse.result('{}');
  }

  @override
  List<Object?> get rules {
    final seenAt = _seenAt;
    return seenAt == null || now() - seenAt > _ruleMs ? const [] : _rules;
  }

  /// A server in the app itself, on the phone, that only the app can reach.
  @override
  Future<Uri?> answerOf(String id) async {
    final server = await (_server ??= _serve());
    return Uri(scheme: 'http', host: '127.0.0.1', port: server.port, pathSegments: [_secret, id]);
  }

  /// Other apps on the phone could ask the server too.
  final String _secret = now().hashCode.toRadixString(36) + identityHashCode(Object()).toRadixString(36);

  Future<HttpServer> _serve() async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    Zone.root.run(() => server.listen((request) async {
          try {
            await _answer(request);
          } catch (_) {
            // The app didn't wait for it.
          }
        }));
    return server;
  }

  Future<void> _answer(HttpRequest request) async {
    await request.drain<void>();
    final path = request.uri.pathSegments;
    final rule = _rules.whereType<Map<String, Object?>>().where((rule) => path.length == 2 && path[0] == _secret && rule['id'] == path[1]);
    final given = rule.isEmpty ? null : rule.first['response'];
    final response = request.response;
    if (given is! Map<String, Object?>) {
      response.statusCode = HttpStatus.badGateway;
      await response.close();
      return;
    }
    final delay = rule.first['delayMs'];
    if (delay is num) await Future<void>.delayed(Duration(milliseconds: delay.round()));
    response.statusCode = given['status'] as int;
    for (final pair in given['headers'] as List<Object?>) {
      final header = pair as List<Object?>;
      header[0] == 'content-type' ? response.headers.set('content-type', '${header[1]}') : response.headers.add('${header[0]}', '${header[1]}');
    }
    final body = base64.decode(given['body'] as String);
    if (request.method != 'HEAD') {
      response.contentLength = body.length;
      response.add(body);
    }
    await response.close();
  }
}

/// Have the app begin, with us in it.
dynamic start(int bodyLimit, dynamic Function() main) {
  final zone = quiet(() {
    link = _Service(bodyLimit);
    install();
    return zoneForMain();
  });
  return zone == null ? main() : zone.run(main);
}
