// Makes a call and ends in the way it is told to.
import 'dart:io';

Future<void> main(List<String> args) async {
  final client = HttpClient();
  final response = await (await client.getUrl(Uri.parse('${Platform.environment['ORIGIN']}/json'))).close();
  await response.drain<void>();
  switch (args[0]) {
    case 'exit':
      exit(4);
    case 'kill':
      Process.killPid(pid, ProcessSignal.sigkill);
      break;
    case 'error':
      throw StateError('that is it');
    case 'wait':
      print('waiting');
      for (var i = 0; i < 100; i++) {
        await Future<void>.delayed(const Duration(milliseconds: 100));
        await (await (await client.getUrl(Uri.parse('${Platform.environment['ORIGIN']}/json'))).close()).drain<void>();
        if (i == 25) break;
      }
      print('done');
  }
  client.close();
}
