import requests as http

def quote():
    availability = http.get("https://inventory.example/availability")
    return http.get("https://pricing.example/quote")
