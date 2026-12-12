const url = new URL(process.env.STUDIO_DOCS_URL || 'https://lanej.io/studio/');
url.protocol = 'https:';

export const origin = url.origin;
export const base = url.pathname.replace(/\/+$/, '');
