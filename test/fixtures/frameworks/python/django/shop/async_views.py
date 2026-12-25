import os

import httpx
from django.http import JsonResponse

ORIGIN = os.environ['ORIGIN']


async def checkout(request):
    async with httpx.AsyncClient() as client:
        user = await client.get(ORIGIN + '/json?call=first')  # first
        stock = await client.get(ORIGIN + '/json?call=second')  # second
    return JsonResponse({'first': user.json(), 'second': stock.json()}, headers={'X-App': 'shop'})
