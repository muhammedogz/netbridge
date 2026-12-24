/** A web server in front of php-fpm, as far as a GET takes one. */
import net from 'net';

const record = (type, content = Buffer.alloc(0)) => {
  const head = Buffer.from([1, type, 0, 1, 0, 0, 0, 0]);
  head.writeUInt16BE(content.length, 4);
  return Buffer.concat([head, content]);
};

/** Names and values of less than 128 bytes have their length in one, others in four. */
const lengthOf = (text) => {
  const size = Buffer.byteLength(text);
  const four = Buffer.alloc(4);
  four.writeUInt32BE((size | 0x80000000) >>> 0);
  return size < 128 ? Buffer.from([size]) : four;
};

const BEGIN = 1;
const PARAMS = 4;
const STDIN = 5;
const STDOUT = 6;

/** The answer of a script to `GET uri`: headers and body. */
export function askFpm(port, script, uri) {
  const params = Object.entries({
    SCRIPT_FILENAME: script, SCRIPT_NAME: '/index.php', REQUEST_METHOD: 'GET', REQUEST_URI: uri, SERVER_PROTOCOL: 'HTTP/1.1', HTTP_HOST: 'shop.test',
  }).flatMap(([name, value]) => [lengthOf(name), lengthOf(value), Buffer.from(name + value)]);
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = net.connect(port, '127.0.0.1').on('error', reject).on('data', (data) => chunks.push(data));
    socket.on('close', () => {
      const all = Buffer.concat(chunks);
      let text = '';
      for (let at = 0; at + 8 <= all.length; ) {
        const end = at + 8 + all.readUInt16BE(at + 4);
        if (all[at + 1] === STDOUT) text += all.toString('utf8', at + 8, end);
        at = end + all[at + 6];
      }
      resolve(text);
    });
    socket.write(Buffer.concat([record(BEGIN, Buffer.from([0, 1, 0, 0, 0, 0, 0, 0])), record(PARAMS, Buffer.concat(params)), record(PARAMS), record(STDIN)]));
  });
}
