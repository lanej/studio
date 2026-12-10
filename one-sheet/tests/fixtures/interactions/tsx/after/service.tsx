import http from 'axios';
export async function quote() {
    const availability = await http.get('https://inventory.example/availability');
    return http.get('https://pricing.example/quote');
}
