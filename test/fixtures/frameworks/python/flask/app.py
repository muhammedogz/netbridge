import os
from concurrent.futures import ThreadPoolExecutor

import requests
from flask import Flask, jsonify

ORIGIN = os.environ['ORIGIN']
app = Flask(__name__)
pool = ThreadPoolExecutor(2)


def stock():
    return requests.get(ORIGIN + '/json?call=second').json()  # second


@app.route('/checkout')
def checkout():
    user = requests.get(ORIGIN + '/json?call=first').json()  # first
    return jsonify(first=user, second=pool.submit(stock).result()), 200, {'X-App': 'shop'}
