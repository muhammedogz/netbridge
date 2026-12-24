// The way in for `dart run`. What starts netbridge has Dart wait before main(),
// loads this file through the VM service and calls start(). See src/dart.ts.
//
// Messages go to files in a folder that netbridge reads. A write to a file is
// done once it returns, so nothing is lost when the process ends, whatever way
// that happens. And nothing has to be kept open that would keep it from ending.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'netbridge.dart';

/// Bytes of one file, and how many may be there that nobody has read.
const int _fileSize = 1024 * 1024;
const int _maxFiles = 64;

class _Files implements Link {
  _Files(this._folder, this.port, this._token, this.bodyLimit);
  final String _folder;
  final String _token;
  @override
  final int port;
  @override
  final int bodyLimit;

  /// Isolates have the pid in common.
  final String _name = '$pid-${DateTime.now().microsecondsSinceEpoch}-${identityHashCode(Object())}';
  RandomAccessFile? _file;
  int _count = 0;
  int _size = 0;
  bool _isOver = false;

  String _path(int number) => '$_folder/$_name-$number.ndjson';

  @override
  void send(Map<String, Object?> message) {
    if (_isOver) return;
    try {
      final line = utf8.encode('${jsonEncode(message)}\n');
      if (_file == null || _size > _fileSize) _next();
      _file?.writeFromSync(line);
      _size += line.length;
    } on FileSystemException {
      // The folder is gone, and netbridge with it, or the disk is full.
      _isOver = true;
    }
  }

  void _next() {
    final file = _file;
    _file = null;
    file?.closeSync();
    // netbridge deletes each file once it has read all of it.
    if (_count >= _maxFiles && File(_path(_count - _maxFiles)).existsSync()) {
      _isOver = true;
      return;
    }
    _file = File(_path(_count++)).openSync(mode: FileMode.writeOnlyAppend);
    _size = 0;
  }

  String _text = '';
  List<Object?> _rules = const [];

  @override
  List<Object?> get rules {
    if (_isOver) return const [];
    final text = File('$_folder/rules.json').readAsStringSync();
    if (text != _text) {
      _rules = jsonDecode(text) as List<Object?>;
      _text = text;
    }
    return _rules;
  }

  @override
  Future<Uri?> answerOf(String id) async {
    // If netbridge was killed, the file with the rules is still there.
    final socket = await Socket.connect(InternetAddress.loopbackIPv4, port, timeout: const Duration(milliseconds: 500));
    socket.destroy();
    return Uri(scheme: 'http', host: '127.0.0.1', port: port, pathSegments: ['__mock', id], queryParameters: {'token': _token});
  }
}

/// Returns the zone for main(), which knows what request it is that a call is made for.
Zone? start() => quiet(() {
      final env = Platform.environment;
      final folder = env['NETBRIDGE_DART'];
      final port = int.tryParse(env['NETBRIDGE_PORT'] ?? '');
      if (folder == null || port == null) return null;
      link = _Files(folder, port, env['NETBRIDGE_TOKEN'] ?? '', int.tryParse(env['NETBRIDGE_BODY_LIMIT'] ?? '') ?? 256 * 1024);
      install();
      return zoneForMain();
    });
