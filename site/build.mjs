/**
 * Builds the site into site/dist: the page, and the demo on it, which is the real UI (ui-src) with demo.js in
 * place of a running netbridge. What the page has in common with the README and the UI is taken from there, so
 * it can't fall behind: the languages, the line for agents, the colours and the theme.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const out = path.join(root, 'site', 'dist');

// What the UI has for agents holds its own address. In the demo, that is the one netbridge usually has.
const port = cut('src/protocol.ts', /DEFAULT_PORT = (\d+)/);

await build({
  configFile: false,
  root: path.join(root, 'ui-src'),
  // Relative, as the site can be in a folder of its host.
  base: './',
  logLevel: 'warn',
  plugins: [
    react(),
    { name: 'demo', transformIndexHtml: () => [{ tag: 'script', attrs: { src: 'demo.js' }, injectTo: 'head-prepend' }] },
  ],
  define: { 'window.location.origin': `"http://localhost:${port}"`, 'window.location.port': `"${port}"` },
  build: { outDir: path.join(out, 'demo'), emptyOutDir: true },
});

const escaped = (text) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** What `pattern` finds in a file. The page would be broken without it, so not finding it is an error. */
function cut(file, pattern) {
  const found = pattern.exec(read(file));
  if (!found) throw new Error(`site: nothing in ${file} matches ${pattern}`);
  return found[1];
}

/** A command to copy; `start`, the part that all of them share, is dim. */
function row(name, doc, start, rest, note = '') {
  const command = escaped([start, rest].filter(Boolean).join(' '));
  return `<tr>
          <th scope="row"><a href="${doc}">${escaped(name)}</a></th>
          <td><code>${start && `<span>${start}</span> `}${escaped(rest)}</code></td>
          <td class="note">${escaped(note)}</td>
          <td><button type="button" data-copy="${command}" aria-label="Copy ${command}">Copy</button></td>
        </tr>`;
}
const DOCS = 'https://github.com/muhammedogz/netbridge/blob/main/docs';
const agentCommands = [
  row('Skill', `${DOCS}/ai-agents.md`, '', cut('README.md', /^(npx skills add .+)$/m)),
  row('MCP server', `${DOCS}/ai-agents.md`, '', cut('README.md', /^(claude mcp add .+)$/m)),
];

/** A row of the README's table: the language, the command to try, and a link with maybe a note. */
const ROW = /^\| (.+?) \| `npx netbridge (.+?)` \| \[.+?\]\((.+?)\)(?:, )?(.*?) \|$/gm;
const languages = [...read('README.md').matchAll(ROW)].map(([, name, command, doc, note]) => row(name, doc, 'npx netbridge', command, note));
if (languages.length === 0) throw new Error('site: no languages found in README.md');

/** Where the site is. Link previews need whole addresses; everything else is relative. */
const url = 'https://muhammedogz.github.io/netbridge/';
const { version } = JSON.parse(read('package.json'));

const parts = {
  url,
  theme: `<script>\n${cut('ui-src/public/theme.js', /^(\(function [\s\S]+)/m)}</script>`,
  languages: languages.join('\n        '),
  frameworks: escaped(cut('README.md', /(Tested with .+?\.)$/m)),
  agentCommands: agentCommands.join('\n        '),
  agent: escaped(cut('README.md', /Paste this line into the chat:\s+```\n([\s\S]+?)\n```/)),
  version,
};
const page = read('site/index.html').replace(/\{\{(\w+)\}\}/g, (_, name) => parts[name]);
fs.writeFileSync(path.join(out, 'index.html'), page);
// The tokens are what the stylesheet of the UI starts with.
fs.writeFileSync(path.join(out, 'tokens.css'), cut('ui-src/src/styles.css', /^([\s\S]+?)\n\* \{/));

fs.copyFileSync(path.join(root, 'site', 'demo.js'), path.join(out, 'demo', 'demo.js'));
const recording = JSON.parse(read('site/traffic.json'));
recording.config.version = version;
fs.writeFileSync(path.join(out, 'traffic.json'), JSON.stringify(recording));
for (const file of ['site/og.png', 'site/apple-touch-icon.png', 'ui-src/public/favicon.svg', 'ui-src/public/favicon.ico']) {
  fs.copyFileSync(path.join(root, file), path.join(out, path.basename(file)));
}
console.log(`site: ${languages.length} languages, in ${path.relative(process.cwd(), out)}`);
