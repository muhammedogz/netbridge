"""Calls that mock rules apply to, by each client. Prints what the app gets."""
import asyncio
import sys
import time
import urllib.error
import urllib.request

import cases

ORIGIN = cases.ORIGIN


def by_urllib(method, url, body, timeout):
    try:
        response = urllib.request.urlopen(urllib.request.Request(url, body, {'Origin': 'http://app.test'}, method=method), timeout=timeout)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        return response.status, response.headers.get('x-mock'), response.read()


def by_requests(method, url, body, timeout):
    response = cases.requests.request(method, url, data=body, timeout=timeout)
    return response.status_code, response.headers.get('x-mock'), response.content


def by_httpx(method, url, body, timeout):
    with cases.httpx.Client(timeout=timeout) as client:
        response = client.request(method, url, content=body)
    return response.status_code, response.headers.get('x-mock'), response.content


def by_httpx_async(method, url, body, timeout):
    async def run():
        async with cases.httpx.AsyncClient(timeout=timeout) as client:
            return await client.request(method, url, content=body)
    response = asyncio.run(run())
    return response.status_code, response.headers.get('x-mock'), response.content


def by_aiohttp(method, url, body, timeout):
    async def run():
        async with cases.aiohttp.ClientSession(timeout=cases.aiohttp.ClientTimeout(sock_read=timeout)) as session:
            async with session.request(method, url, data=body) as response:
                return response.status, response.headers.get('x-mock'), await response.read()
    return asyncio.run(run())


CLIENTS = {'urllib': by_urllib}
if cases.requests:
    CLIENTS['requests'] = by_requests
if cases.httpx:
    CLIENTS.update(httpx=by_httpx, httpx_async=by_httpx_async)
if cases.aiohttp:
    CLIENTS['aiohttp'] = by_aiohttp

for name, send in CLIENTS.items():
    # The first call takes longer than the others.
    send('POST', ORIGIN + '/echo', b'first', 30)
    for what, url, timeout in (
        ('answer', ORIGIN + '/answer', 5),
        ('nowhere', 'https://nowhere.test/items', 5),
        ('refuse', ORIGIN + '/refuse', 5),
        ('late', ORIGIN + '/echo?late', 5),
        ('too-late', ORIGIN + '/echo?late', 0.1),
        ('real', ORIGIN + '/echo', 5),
    ):
        start = time.monotonic()
        try:
            status, header, body = send('POST', '%s%sby=%s' % (url, '&' if '?' in url else '?', name), b'sent', timeout)
            seen = '%s %s %s' % (status, header, body.decode())
        except Exception as error:
            seen = type(error).__name__
        print(name, what, 'late' if time.monotonic() - start > 0.9 else 'in time', seen)
sys.stdout.flush()
