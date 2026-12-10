package checkout

import nethttp "net/http"

func quote() (*nethttp.Response, error) {
	return nethttp.Get("https://pricing.example/quote")
}
