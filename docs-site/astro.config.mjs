import { defineConfig } from 'astro/config';
import { unified } from '@astrojs/markdown-remark';
import starlight from '@astrojs/starlight';
import sage from '../indie/resources/sage-terminal-ui.json' with { type: 'json' };
import { base, origin } from './site-url.mjs';

export default defineConfig({
  site: origin,
  base: base || '/',
  trailingSlash: 'always',
  devToolbar: { enabled: false },
  markdown: { processor: unified({ remarkPlugins: [projectLinks] }) },
  integrations: [starlight({
    title: 'Studio',
    logo: { src: '../indie/docs/brand/studio-mark.svg' },
    components: {
      ThemeProvider: './src/components/ThemeProvider.astro',
      PageTitle: './src/components/PageTitle.astro',
    },
    customCss: ['./src/styles/sage-midnight.css', './src/styles/wirelit.css', './src/styles/component-guides.css'],
    expressiveCode: { customizeTheme: sageCodeTheme },
    description: 'Guides and Connect API references for the Studio collection.',
    social: [{ icon: 'github', label: 'Studio on GitHub', href: 'https://github.com/lanej/studio' }],
    sidebar: [
      { label: 'Overview', slug: '' },
      { label: 'Guides', collapsed: true, items: [{ autogenerate: { directory: 'guides' } }] },
      { label: 'Local APIs', slug: 'local-apis' },
      { label: 'API reference', items: [
        { label: 'Producer', slug: 'reference/producer' },
        { label: 'Publisher', slug: 'reference/publisher' },
        { label: 'Copydesk', slug: 'reference/copydesk' },
      ] },
    ],
  })],
});

function sageCodeTheme(theme) {
  if (theme.type !== 'dark') return;
  const { roles } = sage;
  theme.fg = roles.text;
  theme.bg = roles['tool.output.bg'];
  theme.colors['editor.foreground'] = theme.fg;
  theme.colors['editor.background'] = theme.bg;
  theme.styleOverrides.frames.editorBackground = theme.bg;
  theme.styleOverrides.frames.terminalBackground = theme.bg;
  theme.settings.push(
    { scope: 'comment', settings: { foreground: roles['syntax.comment'] } },
    { scope: 'keyword, storage', settings: { foreground: roles['syntax.keyword'] } },
    { scope: 'entity.name.function, support.function', settings: { foreground: roles['syntax.function'] } },
    { scope: 'string', settings: { foreground: roles['syntax.string'] } },
    { scope: 'entity.name.type, support.type', settings: { foreground: roles['syntax.type'] } },
    { scope: 'constant.numeric', settings: { foreground: roles['syntax.number'] } },
  );
}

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
