/**
 * Apps on the frameworks that people use on the JVM and on .NET, started the
 * way their guides say. Their build tools get them from Maven Central and
 * NuGet, which takes a while, so they are left out unless
 * NETBRIDGE_TEST_FRAMEWORKS names the languages (`java`, `kotlin`, `dotnet`)
 * to try, see ci.yml. NETBRIDGE_TEST_ONLY is a pattern for the names of apps.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { check, endedAll, firstAnswer, freePort } from './framework.mjs';
import { CLI, FIXTURES, runCli, settled, startOrigin, waitFor } from './helpers.mjs';

const wanted = process.env.NETBRIDGE_TEST_FRAMEWORKS?.split(/[ ,]+/) ?? [];
const only = new RegExp(process.env.NETBRIDGE_TEST_ONLY ?? '');
const FOLDER = path.join(FIXTURES, 'frameworks');

/**
 * Gradle has a daemon that runs the builds, and that is mostly there before
 * netbridge. This one is ours, so that it can be stopped without the user's. The
 * compiler of Kotlin would have one more.
 */
const daemons = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-gradle-'));
// Also if no app is tried.
process.on('exit', () => fs.rmSync(daemons, { recursive: true, force: true }));
const GRADLE = ['gradle', `-Dorg.gradle.daemon.registry.base=${daemons}`, '-Dorg.gradle.daemon.idletimeout=600000', '-Pkotlin.compiler.execution.strategy=in-process', '--console=plain'];

const watch = (...options) => ['dotnet', 'watch', '--non-interactive', ...options, 'run', '--urls', 'http://127.0.0.1:PORT'];

const APPS = {
  java: [
    {
      name: 'Spring Boot with Maven',
      folder: 'spring-boot',
      command: ['mvn', '-B', 'spring-boot:run'],
      compile: ['mvn', '-B', '-q', 'compile'],
      url: '/checkout',
      file: 'src/main/java/shop/Prices.java',
    },
    {
      name: 'Spring Boot with Gradle, on virtual threads',
      folder: 'spring-boot',
      command: [...GRADLE, 'bootRun'],
      compile: [...GRADLE, 'classes'],
      env: { SPRING_THREADS_VIRTUAL_ENABLED: 'true' },
      url: '/checkout',
      file: 'src/main/java/shop/Prices.java',
    },
    {
      name: 'Spring Boot with WebFlux and WebClient',
      folder: 'webflux',
      command: ['mvn', '-B', 'spring-boot:run'],
      compile: ['mvn', '-B', '-q', 'compile'],
      url: '/checkout',
      file: 'src/main/java/shop/Checkout.java',
    },
    // The servers of these two are built on Netty, and so are their own clients. That of Quarkus is the one of Vert.x.
    ...[
      { name: 'Quarkus', folder: 'quarkus', command: ['mvn', '-B', 'quarkus:dev'], env: { QUARKUS_ANALYTICS_DISABLED: 'true' } },
      { name: 'Micronaut', folder: 'micronaut', command: ['mvn', '-B', 'mn:run'], unseen: 'the client of Micronaut' },
    ].flatMap((app) => [
      { ...app, name: `${app.name} with its own client`, url: '/checkout', file: 'src/main/java/shop/Checkout.java', ...(app.unseen && { sees: 'nothing' }) },
      { ...app, name: `${app.name} with the client of the JDK`, url: '/plain', file: 'src/main/java/shop/Plain.java' },
    ]),
  ],
  kotlin: [
    {
      name: 'Spring Boot in Kotlin, with coroutines',
      folder: 'spring-boot',
      command: [...GRADLE, 'bootRun'],
      compile: [...GRADLE, 'classes'],
      url: '/checkout',
      file: 'src/main/kotlin/shop/App.kt',
    },
    {
      name: 'Spring Boot in Kotlin, with WebFlux and WebClient',
      folder: 'webflux',
      command: [...GRADLE, 'bootRun'],
      compile: [...GRADLE, 'classes'],
      url: '/checkout',
      file: 'src/main/kotlin/shop/App.kt',
    },
    ...[
      ['netty', 'okhttp', 'all'],
      ['cio', 'java', 'calls'],
      ['netty', 'cio', 'nothing', 'the CIO engine of Ktor'],
      ['cio', 'apache5', 'nothing', "Apache's async client"],
      ['tomcat', 'okhttp', 'all'],
    ].map(([server, client, sees, unseen]) => ({
      name: `Ktor on ${server} with ${client}`,
      folder: 'ktor',
      command: [...GRADLE, 'run'],
      compile: [...GRADLE, 'classes'],
      env: { SERVER: server, CLIENT: client },
      url: '/checkout',
      file: 'src/main/kotlin/shop/App.kt',
      sees,
      unseen,
      // Its client goes on in a coroutine of its own, away from the code that asked for the call.
      hasLines: false,
    })),
  ],
  dotnet: [
    ...[
      // To change a constant takes a restart of the app, and the others get a hot reload.
      { name: 'a minimal API', url: '/checkout', file: 'Minimal.cs' },
      { name: 'MVC and a typed client', url: '/orders', file: 'Prices.cs', isLineOff: true },
      { name: 'Blazor Server', url: '/shop', file: 'Components/Page.razor', isLineOff: true },
      // The command starts the app without the variable that netbridge is in.
      { name: 'without hot reload', url: '/checkout', file: 'Minimal.cs', options: ['--no-hot-reload'], sees: 'nothing' },
    ].map(({ options = [], ...app }) => ({ ...app, name: `ASP.NET Core, ${app.name}`, folder: 'aspnetcore', command: watch(...options), endsBy: 'key' })),
    { name: 'ASP.NET Core with dotnet run', folder: 'aspnetcore', command: ['dotnet', 'run', '--urls', 'http://127.0.0.1:PORT'], url: '/checkout', file: 'Minimal.cs', reloads: false, endsBy: 'group' },
  ],
};

describe('an app on a framework of the JVM or .NET', { skip: process.platform === 'win32' && 'not on Windows', timeout: 1_800_000 }, () => {
  let origin;
  before(async () => {
    origin = await startOrigin();
  });
  after(async () => {
    await origin?.close();
    if (fs.readdirSync(daemons).length > 0) spawnSync(GRADLE[0], [...GRADLE.slice(1), '--stop']);
  });

  /** Runs `work` in a copy of the app. */
  async function inCopy(folder, work) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-framework-'));
    try {
      fs.cpSync(path.join(FOLDER, folder), cwd, { recursive: true });
      await work(cwd);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }

  // It has no server that could be asked for something: it makes a call, prints the answer, and waits.
  const worker = 'a worker service of .NET';
  if (only.test(worker)) {
    it(worker, { skip: !wanted.includes('dotnet') && 'not asked for', timeout: 600_000 }, () =>
      inCopy('dotnet/worker', async (cwd) => {
        const nb = await runCli({ command: ['dotnet', 'run'], cwd, env: { ORIGIN: origin.url }, detached: true });
        try {
          await waitFor(() => nb.printed.stdout.split('{"route":"json","ok":true}').length > 3, { timeoutMs: 120_000, label: `three answers\n${nb.output}` });
          const calls = (await nb.requests()).filter(settled);
          const line = fs.readFileSync(path.join(cwd, 'Program.cs'), 'utf8').split('\n').findIndex((text) => text.endsWith('// first')) + 1;
          assert.ok(calls.length >= 3, nb.output);
          for (const { url, status, stack, parentId } of calls) {
            assert.deepEqual([url, status, stack[0].file, stack[0].line, parentId ?? null], [`${origin.url}/json?call=first`, 200, 'Program.cs', line, null]);
          }
          process.kill(-nb.child.pid, 'SIGINT');
          const { code, signal } = await nb.exited;
          assert.ok(code === 0 || code === 130 || signal === 'SIGINT', `${code} ${signal}`);
        } finally {
          await nb.stop();
        }
      })
    );
  }

  const inTerminal = 'dotnet watch, which takes a Ctrl+C from a terminal';
  if (only.test(inTerminal)) {
    it(inTerminal, { skip: !wanted.includes('dotnet') ? 'not asked for' : process.platform !== 'linux' && 'needs the script command of Linux', timeout: 600_000 }, () =>
      inCopy('dotnet/aspnetcore', async (cwd) => {
        const port = await freePort();
        const mark = randomUUID();
        const command = [process.execPath, CLI, '--port', '0', '--', ...watch()].map((part) => `'${part.replace('PORT', port)}'`).join(' ');
        const child = spawn('script', ['-qfec', command, '/dev/null'], { cwd, env: { ...process.env, ORIGIN: origin.url, NB_TEST_MARK: mark }, detached: true });
        const of = { output: '' };
        child.stdout.on('data', (data) => (of.output += data));
        const exited = new Promise((resolve) => child.on('close', resolve));
        try {
          await firstAnswer(`http://127.0.0.1:${port}/checkout`, of);
          child.stdin.write('\x03');
          await endedAll(port, mark, of.output);
          await exited;
        } finally {
          // With its terminal all of it goes, if there still is something.
          child.kill('SIGKILL');
        }
      })
    );
  }

  for (const [language, apps] of Object.entries(APPS)) {
    for (const { name, folder, ...app } of apps) {
      if (!only.test(name)) continue;
      it(name, { skip: !wanted.includes(language) && 'not asked for', timeout: 600_000 }, (t) =>
        inCopy(path.join(language, folder), async (cwd) => {
          // What starts the daemon must not be under netbridge.
          if (app.compile?.[0] === 'gradle') spawnSync(app.compile[0], app.compile.slice(1), { cwd, stdio: 'ignore' });
          await check(t, origin, { ...app, cwd });
        })
      );
    }
  }
});
