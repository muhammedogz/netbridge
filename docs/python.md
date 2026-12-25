# Python

```bash
npx netbridge python manage.py runserver
npx netbridge uvicorn main:app --reload
npx netbridge python import.py
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

This works from Python 3.8 on, and you don't install or import anything in your Python project. A call shows up with its headers, bodies and the lines of your code it came from, as on Node. Mock rules apply too.

netbridge captures calls made with:

- `http.client` and urllib, which also covers urllib3, requests and boto3
- httpx 0.21 or later and httpx2, HTTP/2 included, which also covers the OpenAI and Anthropic SDKs
- aiohttp
- grpcio 1.32 or later, with threads or asyncio, which also covers the Google Cloud clients. See [HTTP/2 and gRPC](grpc.md)

It groups the calls of a server under the request they were made for. Django, Flask, FastAPI, Starlette, Quart, Litestar, aiohttp, Tornado and Sanic all work, and so does any other WSGI or ASGI app under uvicorn, gunicorn, hypercorn, waitress, gevent or Werkzeug. The servers of grpcio work too, those on asyncio from grpcio 1.42 on. netbridge follows a request through `await` and into the threads and thread pools it uses.

A few things don't work, or work differently:

- netbridge gets into Python through `PYTHONPATH`. When npm or a tool on Python such as Pipenv, Hatch or honcho sets that variable for your app, netbridge adds its folder to the new value. In a Makefile, a Procfile or a shell file it can't, and the list stays empty. Write `PYTHONPATH="src:$PYTHONPATH"` there, or `$$PYTHONPATH` in a Makefile.
- If your app itself reads `PYTHONPATH` from a `.env` file, set it on the command instead: `PYTHONPATH=src netbridge python manage.py runserver`. python-dotenv leaves a variable alone that already has a value.
- `python -I`, `-E` and `-S` keep netbridge out, and so do apps packed with PyInstaller or pex.
- Calls through pycurl, curl_cffi and primp don't show up, as these are written in C or Rust. Neither do those of niquests, grpclib, Tornado's `AsyncHTTPClient` and Twisted's `Agent`, which Scrapy uses. netbridge names such a client above the list once your app uses it.
- Calls that a process pool or a Celery worker makes stand on their own, without the request that asked for them.
- `--overlay` doesn't add its bubble to the pages of a Python server.
- The traceback of a call that failed has a few more lines, from files in a folder named `_netbridge`.

## With your framework

Put `netbridge` in front of the command that starts your app for development. Each of these was tested with the version named here. After a change to your code the reloaded app stays in the list.

| Framework | Command |
|---|---|
| Django 6.1, sync and async views | `npx netbridge python manage.py runserver` |
| FastAPI 0.168 | `npx netbridge fastapi dev` |
| FastAPI under uvicorn | `npx netbridge uvicorn main:app --reload` |
| Flask 3.1 | `npx netbridge flask run --debug` |

None of them needs a setting. With uv, start its command: `npx netbridge uv run python manage.py runserver`.
