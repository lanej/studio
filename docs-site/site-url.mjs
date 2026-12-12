const url = new URL(process.env.STUDIO_DOCS_URL || 'https://lanej.io/studio/');
url.protocol = 'https:';

const preview = process.env.STUDIO_DOCS_PREVIEW_NUMBER;
if (preview) {
  if (!/^[1-9][0-9]*$/.test(preview)) throw new Error('Invalid preview PR number');
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/previews/pr-${preview}/`;
}

export const origin = url.origin;
export const base = url.pathname.replace(/\/+$/, '');
