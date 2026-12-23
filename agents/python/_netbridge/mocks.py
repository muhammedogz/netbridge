"""Mock rules. The collector has them, and sends a new list whenever they change.
A call that a rule answers goes to the collector, which knows how to.
"""
import errno
from urllib.parse import quote

from . import link

#: Headers that name the real backend, or that the collector takes for those of a web page and refuses.
NOT_FOR_MOCKS = frozenset((b'host', b'origin', b'referer', b'connection'))


def _matches(rule, method, url):
    if not rule['enabled'] or (rule['method'] and rule['method'] != method):
        return False
    pattern = rule['url']
    if rule.get('exact'):
        return url == pattern
    url = url.lower()
    # `*` is for anything, so that what is between two of them can be looked for from left to right.
    first, *others = pattern.lower().split('*')
    if not others:
        return first in url
    if not url.startswith(first):
        return False
    last = others.pop()
    at = len(first)
    for part in others:
        at = url.find(part, at)
        if at < 0:
            return False
        at += len(part)
    return len(url) - at >= len(last) and url.endswith(last)


def rule_for(method, url):
    """The first rule that applies to a call."""
    method = method.upper()
    for rule in link.rules():
        if _matches(rule, method, url):
            return rule
    return None


def action_of(rule):
    """`response` and `fail` keep a call from the real backend, `delay` holds the answer back."""
    return 'fail' if rule.get('fail') else 'response' if rule.get('response') else 'delay'


def delay_of(rule):
    """In seconds."""
    return rule.get('delayMs', 0) / 1000


def refused(rule):
    """What a call fails with if a rule says so."""
    return ConnectionRefusedError(errno.ECONNREFUSED, 'Connection refused (%s)' % rule['fail'])


def path_of(rule):
    """Where the collector answers for a rule."""
    return '/__mock/' + quote(rule['id'], '')


def headers_for_collector(headers):
    """The headers of a call that goes to the collector instead."""
    own = {'host': '127.0.0.1:%d' % link.PORT, 'connection': 'close', 'x-netbridge-token': link.TOKEN}
    return [(name.encode('ascii'), value.encode('latin-1')) for name, value in own.items()] + [
        (name, value) for name, value in headers if name.lower() not in NOT_FOR_MOCKS
    ]
