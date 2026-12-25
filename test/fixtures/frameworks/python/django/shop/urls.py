from django.urls import path

from . import async_views, views

urlpatterns = [
    path('checkout', views.checkout),
    path('async', async_views.checkout),
]
