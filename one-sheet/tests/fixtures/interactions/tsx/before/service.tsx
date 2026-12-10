import http from 'axios';
export async function quote() {
    return http.get('https://pricing.example/quote');
}
