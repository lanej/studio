import { defineConfig } from 'astro/config';
import { unified } from '@astrojs/markdown-remark';
import starlight from '@astrojs/starlight';

const base = '/studio';
const site = process.env.STUDIO_DOCS_ORIGIN ?? 'https://lanej.io';

export default defineConfig({
  site,
  base,
  trailingSlash: 'always',
  devToolbar: { enabled: false },
  markdown: { processor: unified({ remarkPlugins: [projectLinks] }) },
  integrations: [starlight({
    title: 'Studio',
    customCss: ['./src/styles/wirelit.css'],
    description: 'Guides and Connect API references for the Studio collection.',
    social: [{ icon: 'github', label: 'Studio on GitHub', href: 'https://github.com/lanej/studio' }],
    sidebar: [
      { label: 'Overview', slug: '' },
      { label: 'Local APIs', slug: 'local-apis' },
      { label: 'API reference', items: [
        { label: 'Producer', slug: 'reference/producer' },
        { label: 'Publisher', slug: 'reference/publisher' },
        { label: 'Copydesk', slug: 'reference/copydesk' },
      ] },
    ],
  })],
});

function projectLinks() {
  const rewrite = (url) => typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') &&
    url !== base && !url.startsWith(`${base}/`) ? base + url : url;
  return (tree) => {
    function walk(node) {
      if (node.type === 'link') node.url = rewrite(node.url);
      for (const attribute of Array.isArray(node.attributes) ? node.attributes : []) {
        if (attribute.name === 'href') attribute.value = rewrite(attribute.value);
      }
      for (const child of node.children ?? []) walk(child);
    }
    walk(tree);
  };
}
