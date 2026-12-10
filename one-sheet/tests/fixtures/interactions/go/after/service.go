package checkout

import nethttp "net/http"

func quote() (*nethttp.Response, error) {
	availability, err := nethttp.Get("https://inventory.example/availability")
	if err != nil {
		return nil, err
	}
	if err := availability.Body.Close(); err != nil {
		return nil, err
	}
	return nethttp.Get("https://pricing.example/quote")
}
