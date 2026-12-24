"""HTTP/1.1 as it is on the wire, as far as it is needed to find the bodies."""
import re

_BLANK_LINE = re.compile(rb'\r?\n\r?\n')


def after_headers(data, start=0):
    """Where the header block ends that starts there. None if it goes on."""
    match = _BLANK_LINE.search(data, start)
    return match.end() if match else None


def header_pairs(block):
    """The headers in a block, which starts with the line of the request."""
    pairs = []
    for line in block.split(b'\r\n')[1:]:
        if line[:1] in (b' ', b'\t') and pairs:
            name, value = pairs[-1]
            pairs[-1] = (name, value + b' ' + line.strip())
        elif b':' in line:
            name, _, value = line.partition(b':')
            pairs.append((name, value.strip()))
    return pairs


def is_chunked(headers):
    return any(name.lower() == b'transfer-encoding' and value.lower().endswith(b'chunked') for name, value in headers)


class Dechunker(object):
    """Takes the sizes out of a body that comes in chunks."""

    def __init__(self):
        self.line = b''
        #: Bytes left of this chunk. None while a line is read.
        self.left = None
        self.trailer = False
        self.done = False

    def feed(self, data):
        """The part of the body in `data`."""
        out = []
        at = 0
        while at < len(data) and not self.done:
            if self.left:
                piece = data[at:at + self.left]
                out.append(piece)
                at += len(piece)
                self.left -= len(piece)
                continue
            end = data.find(b'\n', at)
            if end < 0:
                self.line += data[at:]
                break
            line = (self.line + data[at:end]).strip()
            self.line = b''
            at = end + 1
            if self.left == 0:
                self.left = None  # the end of the line that closes a chunk
            elif self.trailer:
                self.done = not line
            else:
                self.left = int(line.split(b';')[0], 16)
                if self.left == 0:
                    self.left = None
                    self.trailer = True
        return b''.join(out)
