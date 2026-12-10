import requests as http

def quote():
    return http.get("https://pricing.example/quote")
