import os
from concurrent.futures import ThreadPoolExecutor

import requests
from django.http import JsonResponse

ORIGIN = os.environ['ORIGIN']
pool = ThreadPoolExecutor(2)


def stock():
    return requests.get(ORIGIN + '/json?call=second').json()  # second


def checkout(request):
    user = requests.get(ORIGIN + '/json?call=first').json()  # first
    return JsonResponse({'first': user, 'second': pool.submit(stock).result()}, headers={'X-App': 'shop'})
