// What captures the calls of an app on Dart. It is loaded into the app by
// main.dart for `dart run`, and by flutter.dart for `flutter run`.
//
// All HTTP in Dart goes through the HttpClient of dart:io, unless a package has
// a client of its own. HttpOverrides lets us put ours around it. Ours hands
// everything on, and tells what it sees.
//
// This has to work with Dart 2.19, so without the syntax of Dart 3.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

/// Takes the messages, and knows the mock rules.
abstract class Link {
  int get bodyLimit;

  /// The port of the collector, or 0 if the app can't reach it.
  int get port;

  /// The rules of now.
  List<Object?> get rules;

  void send(Map<String, Object?> message);

  /// Where to get the answer of the rule with this id from, or null if nobody is there.
  Future<Uri?> answerOf(String id);
}

late Link link;

final bool _isDebug = Platform.environment.containsKey('NETBRIDGE_DEBUG');

/// Do something of ours. If it goes wrong, the app must not notice.
T? quiet<T>(T? Function() act) {
  try {
    return act();
  } catch (error, trace) {
    try {
      if (_isDebug) stderr.writeln('[netbridge] $error\n$trace');
    } catch (_) {}
    return null;
  }
}

/// The id of the inbound request that is being handled, in the zone of its handler.
const Symbol requestKey = #_netbridgeRequest;

final String _process = '$pid-${DateTime.now().microsecondsSinceEpoch.toRadixString(36)}-${identityHashCode(Object()).toRadixString(36)}';
int _count = 0;

/// Milliseconds since 1970, by a clock that never jumps.
final int _startedAt = DateTime.now().microsecondsSinceEpoch;
final Stopwatch _watch = Stopwatch()..start();
double now() => (_startedAt + _watch.elapsedMicroseconds) / 1000;

List<List<String>> pairs(HttpHeaders headers) {
  final all = <List<String>>[];
  headers.forEach((name, values) {
    for (final value in values) {
      all.add([name, value]);
    }
  });
  return all;
}

/// Milliseconds between two messages that have nothing but a number of bytes.
const int _countEvery = 100;

/// One side of a call, of which only the first bytes are passed on.
class _Side {
  _Side(this.phase) : room = link.bodyLimit;
  final String phase;
  int room;
  int counted = 0;
}

/// One call, as it is told. After its end it says nothing more.
class Call {
  final String id = '$_process-${++_count}';
  final _Side _request = _Side('request');
  final _Side _response = _Side('body');
  bool isOver = false;
  Uri? uri;
  double _toldAt = 0;

  void start(String method, Uri uri, {String? source, Map<String, Object?>? rule, String? trace, HttpHeaders? headers}) {
    this.uri = uri;
    final parent = source == null ? Zone.current[requestKey] : null;
    tell('start', {
      'pid': pid,
      'method': method.toUpperCase(),
      'url': urlOf(uri),
      if (source != null) 'source': source,
      if (parent is String) 'parentId': parent,
      if (rule != null) 'mocked': rule['id'],
      if (rule != null) 'mockAction': rule['fail'] != null ? 'fail' : (rule['response'] != null ? 'response' : 'delay'),
      // What starts netbridge makes lines of it.
      if (trace != null) 'trace': trace,
      if (trace != null && Zone.current[originKey] is StackTrace) 'origin': '${Zone.current[originKey]}',
      if (headers != null) 'headers': pairs(headers),
    });
  }

  void tell(String phase, Map<String, Object?> message) {
    if (isOver) return;
    if (phase == 'end' || phase == 'error') {
      if (_request.counted > 0) {
        final size = _request.counted;
        _request.counted = 0;
        tell('request', {'size': size});
      }
      if (_response.counted > 0) message['size'] = _response.counted;
      isOver = true;
    }
    _toldAt = now();
    link.send({'id': id, 'phase': phase, 'ts': _toldAt, ...message});
  }

  void sent(List<int> data) => _piece(_request, data);
  void received(List<int> data) => _piece(_response, data);

  void _piece(_Side side, List<int> data) {
    if (isOver || data.isEmpty) return;
    final part = data.length <= side.room ? data : data.sublist(0, side.room);
    side.room -= part.length;
    final size = data.length + side.counted;
    if (part.isEmpty && now() - _toldAt < _countEvery) {
      side.counted = size;
      return;
    }
    side.counted = 0;
    tell(side.phase, {if (part.isNotEmpty) 'body': base64.encode(part), if (size > part.length) 'size': size});
  }

  void failed(Object error) => tell('error', {'error': '$error'.startsWith('${error.runtimeType}') ? '$error' : '${error.runtimeType}: $error'});
}

/// As it goes over the wire: with a path, and without what is for the client only.
String urlOf(Uri uri) => (uri.path.isEmpty ? uri.replace(path: '/') : uri).removeFragment().toString();

// ---------------------------------------------------------------------------
// Mock rules
// ---------------------------------------------------------------------------

/// See mockMatches() in src/protocol.ts.
Map<String, Object?>? ruleFor(String method, String url) {
  for (final rule in link.rules) {
    if (rule is! Map<String, Object?>) continue;
    final pattern = rule['url'];
    final only = rule['method'];
    if (rule['enabled'] != true || pattern is! String || pattern.isEmpty) continue;
    if (only is String && only.isNotEmpty && only != method.toUpperCase()) continue;
    final bool matches;
    if (rule['exact'] == true) {
      matches = url == pattern;
    } else if (!pattern.contains('*')) {
      matches = url.toLowerCase().contains(pattern.toLowerCase());
    } else {
      matches = RegExp('^${pattern.split('*').map(RegExp.escape).join('.*')}\$', caseSensitive: false, dotAll: true).hasMatch(url);
    }
    if (matches) return rule;
  }
  return null;
}

bool _isOurs(Uri uri) => link.port != 0 && uri.port == link.port && (uri.host == '127.0.0.1' || uri.host == 'localhost');

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

class Overrides extends HttpOverrides {
  Overrides(this._previous);
  final HttpOverrides? _previous;

  @override
  HttpClient createHttpClient(SecurityContext? context) {
    final inner = _previous?.createHttpClient(context) ?? super.createHttpClient(context);
    return quiet(() => _Client(inner)) ?? inner;
  }

  @override
  String findProxyFromEnvironment(Uri url, Map<String, String>? environment) =>
      _previous?.findProxyFromEnvironment(url, environment) ?? super.findProxyFromEnvironment(url, environment);
}

void install() {
  final current = HttpOverrides.current;
  if (current is! Overrides) HttpOverrides.global = Overrides(current);
}

class _Client implements HttpClient {
  _Client(this._inner);
  final HttpClient _inner;

  Future<HttpClientRequest> _open(String method, Uri uri) {
    if (quiet(() => _isOurs(uri)) ?? true) return _inner.openUrl(method, uri);
    final rule = quiet(() => ruleFor(method, urlOf(uri)));
    if (rule != null) return _openMocked(method, uri, rule);
    // It throws right away if there is something wrong with the arguments.
    final opened = _inner.openUrl(method, uri);
    return _told(opened, _start(method, uri, StackTrace.current), null);
  }

  Call? _start(String method, Uri uri, StackTrace trace, [Map<String, Object?>? rule]) =>
      quiet(() => Call()..start(method, uri, rule: rule, trace: '$trace'));

  Future<HttpClientRequest> _told(Future<HttpClientRequest> opened, Call? call, DateTime? notBefore) {
    if (call == null) return opened;
    return opened.then<HttpClientRequest>((request) => _Request(request, call, notBefore), onError: (Object error, StackTrace trace) {
      quiet(() => call.failed(error));
      return Future<HttpClientRequest>.error(error, trace);
    });
  }

  Future<HttpClientRequest> _openMocked(String method, Uri uri, Map<String, Object?> rule) async {
    final trace = StackTrace.current;
    Uri? answer;
    try {
      answer = await link.answerOf('${rule['id']}');
    } catch (_) {}
    // Without a collector there are no rules.
    if (answer == null) return _told(_inner.openUrl(method, uri), _start(method, uri, trace), null);
    final given = rule['delayMs'];
    final delay = Duration(milliseconds: given is num ? given.round() : 0);
    final call = _start(method, uri, trace, rule);
    if (rule['fail'] != null) {
      if (delay > Duration.zero) await Future<void>.delayed(delay);
      final error = SocketException('${rule['fail']}',
          osError: OSError('Connection refused', Platform.isWindows ? 10061 : (Platform.isMacOS || Platform.isIOS ? 61 : 111)),
          address: InternetAddress.tryParse(uri.host),
          port: uri.port);
      quiet(() => call?.failed(error));
      throw error;
    }
    if (rule['response'] == null) return _told(_inner.openUrl(method, uri), call, DateTime.now().add(delay));
    // A client for this call only: the one of the app may have a proxy, and
    // connections that stay open would keep the process from ending.
    final client = HttpOverrides.runWithHttpOverrides(() => HttpClient(), _Plain())
      ..findProxy = null
      ..autoUncompress = _inner.autoUncompress
      ..userAgent = _inner.userAgent;
    try {
      final request = await client.openUrl(method, answer);
      return _Request(request, call ?? (Call()..isOver = true), null, uri);
    } finally {
      client.close();
    }
  }

  /// The way that dart:io reads a path.
  Uri _uri(String host, int port, String path) {
    final hash = path.indexOf('#');
    final rest = hash < 0 ? path : path.substring(0, hash);
    final mark = rest.indexOf('?');
    return Uri(scheme: 'http', host: host, port: port, path: mark < 0 ? rest : rest.substring(0, mark), query: mark < 0 ? null : rest.substring(mark + 1));
  }

  @override
  Future<HttpClientRequest> open(String method, String host, int port, String path) => _open(method, _uri(host, port, path));
  @override
  Future<HttpClientRequest> openUrl(String method, Uri url) => _open(method, url);
  @override
  Future<HttpClientRequest> get(String host, int port, String path) => open('get', host, port, path);
  @override
  Future<HttpClientRequest> getUrl(Uri url) => _open('get', url);
  @override
  Future<HttpClientRequest> post(String host, int port, String path) => open('post', host, port, path);
  @override
  Future<HttpClientRequest> postUrl(Uri url) => _open('post', url);
  @override
  Future<HttpClientRequest> put(String host, int port, String path) => open('put', host, port, path);
  @override
  Future<HttpClientRequest> putUrl(Uri url) => _open('put', url);
  @override
  Future<HttpClientRequest> delete(String host, int port, String path) => open('delete', host, port, path);
  @override
  Future<HttpClientRequest> deleteUrl(Uri url) => _open('delete', url);
  @override
  Future<HttpClientRequest> patch(String host, int port, String path) => open('patch', host, port, path);
  @override
  Future<HttpClientRequest> patchUrl(Uri url) => _open('patch', url);
  @override
  Future<HttpClientRequest> head(String host, int port, String path) => open('head', host, port, path);
  @override
  Future<HttpClientRequest> headUrl(Uri url) => _open('head', url);

  @override
  Duration get idleTimeout => _inner.idleTimeout;
  @override
  set idleTimeout(Duration value) => _inner.idleTimeout = value;
  @override
  Duration? get connectionTimeout => _inner.connectionTimeout;
  @override
  set connectionTimeout(Duration? value) => _inner.connectionTimeout = value;
  @override
  int? get maxConnectionsPerHost => _inner.maxConnectionsPerHost;
  @override
  set maxConnectionsPerHost(int? value) => _inner.maxConnectionsPerHost = value;
  @override
  bool get autoUncompress => _inner.autoUncompress;
  @override
  set autoUncompress(bool value) => _inner.autoUncompress = value;
  @override
  String? get userAgent => _inner.userAgent;
  @override
  set userAgent(String? value) => _inner.userAgent = value;
  @override
  set authenticate(Future<bool> Function(Uri url, String scheme, String? realm)? f) => _inner.authenticate = f;
  @override
  void addCredentials(Uri url, String realm, HttpClientCredentials credentials) => _inner.addCredentials(url, realm, credentials);
  @override
  set connectionFactory(Future<ConnectionTask<Socket>> Function(Uri url, String? proxyHost, int? proxyPort)? f) => _inner.connectionFactory = f;
  @override
  set findProxy(String Function(Uri url)? f) => _inner.findProxy = f;
  @override
  set authenticateProxy(Future<bool> Function(String host, int port, String scheme, String? realm)? f) => _inner.authenticateProxy = f;
  @override
  void addProxyCredentials(String host, int port, String realm, HttpClientCredentials credentials) =>
      _inner.addProxyCredentials(host, port, realm, credentials);
  @override
  set badCertificateCallback(bool Function(X509Certificate cert, String host, int port)? callback) => _inner.badCertificateCallback = callback;
  @override
  set keyLog(Function(String line)? callback) => _inner.keyLog = callback;
  @override
  void close({bool force = false}) => _inner.close(force: force);

  @override
  String toString() => _inner.toString();

  // For what a later Dart adds: without this one, it would not even compile there.
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

/// For a client of our own.
class _Plain extends HttpOverrides {}

class _Request implements HttpClientRequest {
  _Request(this._inner, this._call, this._notBefore, [this._uri]);

  final HttpClientRequest _inner;
  final Call _call;

  /// When the answer may come, if a rule holds it back.
  final DateTime? _notBefore;

  /// The one the app has asked for, if a rule answers.
  final Uri? _uri;
  Future<HttpClientResponse>? _response;
  bool _hasHeaders = false;

  void _tellHeaders() {
    final uri = _uri;
    _call.tell('request', {
      'headers': [
        for (final pair in pairs(_inner.headers))
          (uri != null && pair[0] == 'host') ? ['host', uri.hasPort ? '${uri.host}:${uri.port}' : uri.host] : pair,
      ],
    });
  }

  void _sent(List<int> data) => quiet(() {
        if (!_hasHeaders) {
          _hasHeaders = true;
          _tellHeaders();
        }
        _call.sent(data);
      });

  @override
  void add(List<int> data) {
    _inner.add(data);
    _sent(data);
  }

  @override
  void write(Object? object) {
    final text = '$object';
    _inner.write(text);
    if (text.isNotEmpty) quiet(() => _sent(_inner.encoding.encode(text)));
  }

  @override
  void writeAll(Iterable<dynamic> objects, [String separator = '']) {
    var isFirst = true;
    for (final object in objects) {
      if (!isFirst && separator.isNotEmpty) write(separator);
      isFirst = false;
      write(object);
    }
  }

  @override
  void writeln([Object? object = '']) => write('$object\n');
  @override
  void writeCharCode(int charCode) => write(String.fromCharCode(charCode));

  @override
  Future<dynamic> addStream(Stream<List<int>> stream) => _inner.addStream(stream.map((data) {
        _sent(data);
        return data;
      }));

  @override
  void addError(Object error, [StackTrace? stackTrace]) => _inner.addError(error, stackTrace);
  @override
  Future<dynamic> flush() => _inner.flush();

  @override
  Future<HttpClientResponse> close() {
    final answered = _inner.close();
    quiet(_tellHeaders);
    return _response ??= _wrapped(answered);
  }

  @override
  Future<HttpClientResponse> get done => _response ??= _wrapped(_inner.done);

  Future<HttpClientResponse> _wrapped(Future<HttpClientResponse> answered) => answered.then<HttpClientResponse>((response) async {
        final wait = _notBefore?.difference(DateTime.now());
        if (wait != null && wait > Duration.zero) await Future<void>.delayed(wait);
        // By now they are what went out.
        quiet(_tellHeaders);
        return _answer(response, _call);
      }, onError: (Object error, StackTrace trace) {
        quiet(() => _call.failed(error));
        return Future<HttpClientResponse>.error(error, trace);
      });

  @override
  void abort([Object? exception, StackTrace? stackTrace]) {
    _inner.abort(exception, stackTrace);
    quiet(() => _call.failed(exception ?? const HttpException('Request has been aborted')));
  }

  @override
  bool get persistentConnection => _inner.persistentConnection;
  @override
  set persistentConnection(bool value) => _inner.persistentConnection = value;
  @override
  bool get followRedirects => _inner.followRedirects;
  @override
  set followRedirects(bool value) => _inner.followRedirects = value;
  @override
  int get maxRedirects => _inner.maxRedirects;
  @override
  set maxRedirects(int value) => _inner.maxRedirects = value;
  @override
  int get contentLength => _inner.contentLength;
  @override
  set contentLength(int value) => _inner.contentLength = value;
  @override
  bool get bufferOutput => _inner.bufferOutput;
  @override
  set bufferOutput(bool value) => _inner.bufferOutput = value;
  @override
  Encoding get encoding => _inner.encoding;
  @override
  set encoding(Encoding value) => _inner.encoding = value;
  @override
  String get method => _inner.method;
  @override
  Uri get uri => _uri ?? _inner.uri;
  @override
  HttpHeaders get headers => _inner.headers;
  @override
  List<Cookie> get cookies => _inner.cookies;
  @override
  HttpConnectionInfo? get connectionInfo => _inner.connectionInfo;
  @override
  String toString() => _inner.toString();
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

HttpClientResponse _answer(HttpClientResponse response, Call call) {
  quiet(() => call.tell('response', {
        'status': response.statusCode,
        'statusText': response.reasonPhrase,
        'headers': pairs(response.headers),
        if (response.compressionState == HttpClientResponseCompressionState.decompressed) 'decoded': true,
      }));
  return quiet(() => _Response(response, call)) ?? response;
}

class _Response extends Stream<List<int>> implements HttpClientResponse {
  _Response(this._inner, this._call);
  final HttpClientResponse _inner;
  final Call _call;

  @override
  StreamSubscription<List<int>> listen(void Function(List<int> event)? onData, {Function? onError, void Function()? onDone, bool? cancelOnError}) {
    final tap = _Tap(_call);
    return tap.._inner = _inner.listen(tap._onData(onData), onError: tap._onError(onError), onDone: tap._onDone(onDone), cancelOnError: cancelOnError);
  }

  @override
  Future<HttpClientResponse> redirect([String? method, Uri? url, bool? followLoops]) {
    quiet(() => _call.tell('end', {}));
    // What the client asks next isn't seen by ours, which is around it.
    final location = quiet(() => url ?? _call.uri?.resolve(_inner.headers.value(HttpHeaders.locationHeader)!));
    final next = location == null ? null : quiet(() => Call()..start(method ?? 'GET', location, trace: StackTrace.current.toString()));
    return _inner.redirect(method, url, followLoops).then((response) => next == null ? response : _answer(response, next),
        onError: (Object error, StackTrace trace) {
      quiet(() => next?.failed(error));
      return Future<HttpClientResponse>.error(error, trace);
    });
  }

  @override
  Future<Socket> detachSocket() {
    quiet(() => _call.tell('end', {}));
    return _inner.detachSocket();
  }

  @override
  int get statusCode => _inner.statusCode;
  @override
  String get reasonPhrase => _inner.reasonPhrase;
  @override
  int get contentLength => _inner.contentLength;
  @override
  HttpClientResponseCompressionState get compressionState => _inner.compressionState;
  @override
  bool get persistentConnection => _inner.persistentConnection;
  @override
  bool get isRedirect => _inner.isRedirect;
  @override
  List<RedirectInfo> get redirects => _inner.redirects;
  @override
  HttpHeaders get headers => _inner.headers;
  @override
  List<Cookie> get cookies => _inner.cookies;
  @override
  X509Certificate? get certificate => _inner.certificate;
  @override
  HttpConnectionInfo? get connectionInfo => _inner.connectionInfo;
  @override
  String toString() => _inner.toString();
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

/// Listens to a response along with the app.
class _Tap implements StreamSubscription<List<int>> {
  _Tap(this._call);
  final Call _call;
  late final StreamSubscription<List<int>> _inner;

  void Function(List<int>) _onData(void Function(List<int>)? handle) => (data) {
        quiet(() => _call.received(data));
        handle?.call(data);
      };

  void Function() _onDone(void Function()? handle) => () {
        quiet(() => _call.tell('end', {}));
        handle?.call();
      };

  /// Without one of the app, the error goes where it would without us.
  Function? _onError(Function? handle) => (Object error, StackTrace trace) {
        quiet(() => _call.failed(error));
        if (handle == null) {
          Zone.current.handleUncaughtError(error, trace);
        } else if (handle is void Function(Object, StackTrace)) {
          handle(error, trace);
        } else {
          (handle as dynamic)(error);
        }
      };

  @override
  void onData(void Function(List<int> data)? handleData) => _inner.onData(_onData(handleData));
  @override
  void onError(Function? handleError) => _inner.onError(_onError(handleError));
  @override
  void onDone(void Function()? handleDone) => _inner.onDone(_onDone(handleDone));

  @override
  Future<E> asFuture<E>([E? futureValue]) => _inner.asFuture<E>(futureValue).then((value) {
        quiet(() => _call.tell('end', {}));
        return value;
      }, onError: (Object error, StackTrace trace) {
        quiet(() => _call.failed(error));
        return Future<E>.error(error, trace);
      });

  @override
  Future<void> cancel() {
    quiet(() => _call.tell('end', {'cancelled': true}));
    return _inner.cancel();
  }

  @override
  void pause([Future<void>? resumeSignal]) => _inner.pause(resumeSignal);
  @override
  void resume() => _inner.resume();
  @override
  bool get isPaused => _inner.isPaused;
}

// ---------------------------------------------------------------------------
// The zone of the app
// ---------------------------------------------------------------------------

/// All that the app does happens in here, so that it is known what a call is made for.
Zone zoneForMain() => Zone.root.fork(specification: ZoneSpecification(runUnary: _runUnary));

/// Where a call comes from that a client makes later, in the zone in which it does.
const Symbol originKey = #_netbridgeOrigin;
final Map<Type, bool> _isState = {};

/// The dio package makes calls behind a chain of futures, where no stack leads
/// back to the app. It keeps the one that does, in what it hands along the chain.
StackTrace? _originIn(Object? event) {
  if (event == null || event is num || event is String || event is List || event is bool) return null;
  if (!(_isState[event.runtimeType] ??= '${event.runtimeType}'.startsWith('InterceptorState'))) return null;
  final dynamic data = (event as dynamic).data;
  if (!'${data.runtimeType}'.startsWith('RequestOptions')) return null;
  return data.sourceStackTrace as StackTrace?;
}

/// The id of each request, as several handlers can get to see it.
final Expando<String> _ids = Expando();
final Set<int> _ports = {};

/// All that handles events goes through here. One that is a request gets a zone of its own.
R _runUnary<R, T>(Zone self, ZoneDelegate parent, Zone zone, R Function(T) handle, T event) {
  if (event is HttpRequest) {
    final own = quiet(() {
      final id = _ids[event] ??= _received(event);
      return zone[requestKey] == id ? null : zone.fork(zoneValues: {requestKey: id});
    });
    if (own != null) return parent.runUnary(own, handle, event);
  } else {
    final origin = quiet(() => _originIn(event));
    if (origin != null) return parent.runUnary(zone.fork(zoneValues: {originKey: origin}), handle, event);
  }
  return parent.runUnary(zone, handle, event);
}

String _received(HttpRequest request) {
  final port = request.connectionInfo?.localPort;
  if (port != null && _ports.add(port)) link.send({'kind': 'listen', 'pid': pid, 'port': port});
  final call = Call()..start(request.method, request.requestedUri, source: 'inbound', headers: request.headers);
  final response = request.response;
  void end([Object? _, StackTrace? __]) => quiet(() {
        call.tell('response', {'status': response.statusCode, 'statusText': response.reasonPhrase, 'headers': pairs(response.headers)});
        call.tell('end', {});
      });
  // dart:io listens to it as well, so this hides no error from the app.
  response.done.then(end, onError: end);
  return call.id;
}
