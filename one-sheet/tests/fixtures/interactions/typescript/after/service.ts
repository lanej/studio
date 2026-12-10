import request from 'node-fetch';
export async function quote() {
    const availability = await request('https://inventory.example/availability');
    return request('https://pricing.example/quote');
}
