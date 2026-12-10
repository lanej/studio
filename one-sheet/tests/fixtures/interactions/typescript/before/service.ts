import request from 'node-fetch';
export async function quote() {
    return request('https://pricing.example/quote');
}
