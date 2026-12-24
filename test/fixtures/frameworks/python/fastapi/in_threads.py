import os

import requests
from fastapi import FastAPI, Response

ORIGIN = os.environ['ORIGIN']
app = FastAPI()


@app.get('/checkout')
def checkout(response: Response):
    response.headers['X-App'] = 'shop'
    user = requests.get(ORIGIN + '/json?call=first').json()  # first
    return {'first': user, 'second': requests.get(ORIGIN + '/json?call=second').json()}  # second
