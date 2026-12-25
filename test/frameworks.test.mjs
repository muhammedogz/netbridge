/**
 * Apps on the frameworks that people use, started the way their guides say.
 * What they need isn't among the packages of netbridge, so without it an app
 * is left out. NETBRIDGE_TEST_FRAMEWORKS names the languages (`node`, `python`,
 * `ruby`) whose frameworks have to be there, see ci.yml:
 *
 *   npm install --prefix test/fixtures/frameworks/node
 *   pip install -r test/fixtures/frameworks/python/requirements.txt
 *   BUNDLE_GEMFILE=test/fixtures/frameworks/ruby/Gemfile bundle install, and run this with bundle exec
 *
 * Windows has no signal like the one that ends them here.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { check } from './framework.mjs';
import { FIXTURES, startOrigin } from './helpers.mjs';

const wanted = process.env.NETBRIDGE_TEST_FRAMEWORKS?.split(/[ ,]+/) ?? [];
const only = process.env.NETBRIDGE_TEST_ONLY;
const FOLDER = path.join(FIXTURES, 'frameworks');

const PYTHON = process.env.NETBRIDGE_TEST_PYTHON ?? 'python3';
/** In a virtual environment the programs of the packages are next to it. */
const PYTHON_ENV = { PYTHONDONTWRITEBYTECODE: '1', PATH: [...(path.isAbsolute(PYTHON) ? [path.dirname(PYTHON)] : []), process.env.PATH].join(path.delimiter) };

const PORT = ['--port', 'PORT'];

/** Makes an app where there is none yet, without what would need a database or more gems. */
const RAILS_NEW = ['rails', 'new', '.', '--api', '--skip-bundle', '--skip-git', '--skip-active-record', '--skip-bootsnap', '--skip-test', '--quiet'];

const APPS = {
  node: [
    { name: 'Express', folder: 'express', command: ['node', '--watch', 'server.js'], url: '/checkout', file: 'server.js', needs: ['express', 'axios'] },
    { name: 'Fastify', folder: 'fastify', command: ['node', '--watch', 'server.js'], url: '/checkout', file: 'server.js', needs: ['fastify', 'axios'] },
    { name: 'Hono', folder: 'hono', command: ['tsx', 'watch', 'index.ts'], url: '/checkout', file: 'index.ts', needs: ['hono', '@hono/node-server', 'tsx'] },
    { name: 'NestJS', folder: 'nest', command: ['nest', 'start', '--watch'], url: '/checkout', file: 'src/app.service.ts', needs: ['@nestjs/cli', '@nestjs/core', 'axios'] },
    { name: 'Next.js, a route handler', folder: 'next', command: ['next', 'dev', ...PORT], url: '/checkout', file: 'app/checkout/route.js', needs: ['next'] },
    { name: 'Next.js, a page', folder: 'next', command: ['next', 'dev', ...PORT], url: '/shop', file: 'app/shop/page.jsx', needs: ['next', 'axios'] },
    { name: 'Next.js, an API route', folder: 'next', command: ['next', 'dev', ...PORT], url: '/api/checkout', file: 'pages/api/checkout.js', needs: ['next', 'axios'] },
    { name: 'Next.js, getServerSideProps', folder: 'next', command: ['next', 'dev', ...PORT], url: '/old', file: 'pages/old.jsx', needs: ['next'] },
    { name: 'Nuxt, a server route', folder: 'nuxt', command: ['nuxt', 'dev', ...PORT], url: '/api/checkout', file: 'server/api/checkout.ts', needs: ['nuxt'] },
    { name: 'Nuxt, a page', folder: 'nuxt', command: ['nuxt', 'dev', ...PORT], url: '/shop', file: 'app/pages/shop.vue', needs: ['nuxt'] },
    { name: 'SvelteKit, an endpoint', folder: 'sveltekit', command: ['vite', 'dev', ...PORT], url: '/checkout', file: 'src/routes/checkout/+server.ts', needs: ['@sveltejs/kit'] },
    { name: 'SvelteKit, a page', folder: 'sveltekit', command: ['vite', 'dev', ...PORT], url: '/shop', file: 'src/routes/shop/+page.server.ts', needs: ['@sveltejs/kit', 'axios'] },
    { name: 'React Router', folder: 'react-router', command: ['react-router', 'dev', ...PORT], url: '/shop', file: 'app/routes/shop.tsx', needs: ['@react-router/dev', 'axios'] },
    { name: 'TanStack Start', folder: 'tanstack', command: ['vite', 'dev', ...PORT], url: '/shop', file: 'src/routes/shop.tsx', needs: ['@tanstack/react-start'] },
    { name: 'Astro, an endpoint', folder: 'astro', command: ['astro', 'dev', ...PORT], url: '/checkout', file: 'src/pages/checkout.ts', needs: ['astro'] },
    { name: 'Astro, a page', folder: 'astro', command: ['astro', 'dev', ...PORT], url: '/shop', file: 'src/pages/shop.astro', needs: ['astro', 'axios'] },
  ],
  python: [
    { name: 'Django', folder: 'django', command: [PYTHON, 'manage.py', 'runserver', 'PORT'], url: '/checkout', file: 'shop/views.py', needs: ['django', 'requests'] },
    { name: 'Django, an async view', folder: 'django', command: [PYTHON, 'manage.py', 'runserver', 'PORT'], url: '/async', file: 'shop/async_views.py', needs: ['django', 'httpx'] },
    { name: 'FastAPI', folder: 'fastapi', command: ['fastapi', 'dev', '--port', 'PORT'], url: '/checkout', file: 'main.py', needs: ['fastapi_cli', 'httpx'] },
    { name: 'FastAPI under uvicorn, not async', folder: 'fastapi', command: ['uvicorn', 'in_threads:app', '--reload', '--port', 'PORT'], url: '/checkout', file: 'in_threads.py', needs: ['fastapi', 'uvicorn', 'requests'] },
    { name: 'Flask', folder: 'flask', command: ['flask', 'run', '--debug', '--port', 'PORT'], url: '/checkout', file: 'app.py', needs: ['flask', 'requests'] },
  ],
  ruby: [
    { name: 'Rails', folder: 'rails', make: RAILS_NEW, command: ['bin/rails', 'server', '-p', 'PORT'], url: '/checkout', file: 'app/controllers/shop_controller.rb', needs: ['rails', 'faraday'] },
    { name: 'Sinatra', folder: 'sinatra', command: ['ruby', 'app.rb', '-p', 'PORT'], url: '/checkout', file: 'app.rb', reloads: false, needs: ['sinatra', 'rackup', 'faraday'] },
    { name: 'Sinatra under rackup', folder: 'sinatra', command: ['rackup', '-p', 'PORT'], url: '/checkout', file: 'app.rb', reloads: false, needs: ['sinatra', 'rackup', 'faraday'] },
    { name: 'Sinatra under rerun', folder: 'sinatra', command: ['rerun', '--background', 'ruby app.rb -p PORT'], url: '/checkout', file: 'app.rb', isLate: true, needs: ['sinatra', 'rackup', 'rerun', 'faraday'] },
    { name: 'Grape', folder: 'grape', command: ['rackup', '-p', 'PORT'], url: '/checkout', file: 'api.rb', reloads: false, needs: ['grape', 'rackup', 'faraday'] },
  ],
};

/** The packages out of these that Python has. */
function pythonPackages() {
  const names = [...new Set(APPS.python.flatMap((app) => app.needs))];
  const code = `import importlib.util as u; print(*[n for n in ${JSON.stringify(names)} if u.find_spec(n)])`;
  return (spawnSync(PYTHON, ['-c', code], { encoding: 'utf8' }).stdout ?? '').trim().split(' ');
}

const nodePackages = () => APPS.node.flatMap((app) => app.needs).filter((name) => fs.existsSync(path.join(FOLDER, 'node', 'node_modules', name)));

const rubyPackages = () => (spawnSync('ruby', ['-e', 'puts Gem::Specification.map(&:name).uniq'], { encoding: 'utf8' }).stdout ?? '').trim().split(/\r?\n/);

/** What there is on this machine, for each language. */
const PACKAGES = { node: nodePackages, python: pythonPackages, ruby: rubyPackages };
const ENV = {
  // `npx` and the scripts in a package.json find programs in this way too.
  node: {
    PATH: [path.join(FOLDER, 'node', 'node_modules', '.bin'), path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
    NEXT_TELEMETRY_DISABLED: '1',
    NUXT_TELEMETRY_DISABLED: '1',
    ASTRO_TELEMETRY_DISABLED: '1',
  },
  python: PYTHON_ENV,
  ruby: { LANG: 'C.UTF-8' },
};
/** Where an app is copied to. One on Node has to be below its packages. */
const placeFor = (language) => (language === 'node' ? path.join(FOLDER, 'node', 'run-') : path.join(os.tmpdir(), 'nb-framework-'));

describe('an app on a framework', { skip: process.platform === 'win32' && 'not on Windows' }, () => {
  let origin;
  before(async () => {
    origin = await startOrigin();
  });
  after(() => origin?.close());

  for (const [language, apps] of Object.entries(APPS)) {
    if (wanted.length && !wanted.includes(language)) continue;
    const packages = PACKAGES[language]();
    for (const app of apps) {
      if (only && !app.name.includes(only)) continue;
      const isMissing = !app.needs.every((name) => packages.includes(name));
      it(app.name, { skip: isMissing && wanted.length === 0 && 'not installed' }, async (t) => {
        assert.ok(!isMissing, 'not installed');
        const cwd = fs.mkdtempSync(placeFor(language));
        try {
          if (app.make) {
            const { status, stdout, stderr } = spawnSync(app.make[0], app.make.slice(1), { cwd, encoding: 'utf8' });
            assert.equal(status, 0, stdout + stderr);
          }
          fs.cpSync(path.join(FOLDER, language, app.folder), cwd, { recursive: true });
          await check(t, origin, { ...app, cwd, env: { ...ENV[language], ...app.env } });
        } finally {
          fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
      });
    }
  }
});
