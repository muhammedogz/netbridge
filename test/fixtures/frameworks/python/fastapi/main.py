import os

import httpx
from fastapi import FastAPI, Response

ORIGIN = os.environ['ORIGIN']
app = FastAPI()


@app.get('/checkout')
async def checkout(response: Response):
    response.headers['X-App'] = 'shop'
    async with httpx.AsyncClient() as client:
        user = await client.get(ORIGIN + '/json?call=first')  # first
        stock = await client.get(ORIGIN + '/json?call=second')  # second
    return {'first': user.json(), 'second': stock.json()}
