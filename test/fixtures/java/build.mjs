/**
 * Gets the libraries of the fixture from Maven Central, and compiles it. There
 * are several versions of some of them, which no single project could have.
 *
 * `node build.mjs` prints the arguments that `java` needs for each app. `weaver`
 * makes an agent that can be told to fail.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cache = path.join(here, '..', '..', '..', 'node_modules', '.cache', 'netbridge', 'jars');
const bin = path.join(here, 'bin');
/** The agent as it was built. */
const CORE = path.join(here, '..', '..', '..', 'dist', 'agents', 'java', 'netbridge-core.jar');

const jars = (group, version, ...names) => names.map((name) => `${group}:${name}:${version}`);

const OKHTTP_3 = ['com.squareup.okhttp3:okhttp:3.12.13', 'com.squareup.okio:okio:1.15.0'];
const OKHTTP_4 = ['com.squareup.okhttp3:okhttp:4.12.1', 'com.squareup.okio:okio-jvm:3.6.0', 'org.jetbrains.kotlin:kotlin-stdlib:1.9.10'];
const OKHTTP_5 = ['com.squareup.okhttp3:okhttp-jvm:5.5.1', 'com.squareup.okio:okio-jvm:3.18.1', 'org.jetbrains.kotlin:kotlin-stdlib:2.1.21'];
const APACHE_4 = ['org.apache.httpcomponents:httpclient:4.5.14', 'org.apache.httpcomponents:httpcore:4.4.16', 'commons-logging:commons-logging:1.2', 'commons-codec:commons-codec:1.11'];
const APACHE_5 = ['org.apache.httpcomponents.client5:httpclient5:5.7', ...jars('org.apache.httpcomponents.core5', '5.5.1', 'httpcore5', 'httpcore5-h2'), 'org.slf4j:slf4j-api:2.0.20'];
const COROUTINES_7 = ['org.jetbrains.kotlinx:kotlinx-coroutines-core-jvm:1.7.3'];
const COROUTINES_10 = ['org.jetbrains.kotlinx:kotlinx-coroutines-core-jvm:1.10.2'];
const TOMCAT_9 = ['org.apache.tomcat.embed:tomcat-embed-core:9.0.125', 'org.apache.tomcat:tomcat-annotations-api:9.0.125'];
const TOMCAT_11 = ['org.apache.tomcat.embed:tomcat-embed-core:11.0.30', 'org.apache.tomcat:tomcat-annotations-api:11.0.30'];
const JETTY_9 = jars('org.eclipse.jetty', '9.4.58.v20250814', 'jetty-servlet', 'jetty-security', 'jetty-server', 'jetty-http', 'jetty-io', 'jetty-util');
const JETTY_12 = ['org.eclipse.jetty.ee10:jetty-ee10-servlet:12.1.16', ...jars('org.eclipse.jetty', '12.1.16', 'jetty-security', 'jetty-server', 'jetty-http', 'jetty-io', 'jetty-util', 'jetty-session')];
const UNDERTOW_2 = [
  ...jars('io.undertow', '2.3.27.Final', 'undertow-servlet', 'undertow-core'),
  ...jars('org.jboss.xnio', '3.8.16.Final', 'xnio-api', 'xnio-nio'),
  'org.jboss.logging:jboss-logging:3.4.3.Final',
  'org.jboss.threads:jboss-threads:3.7.0.Final',
  'org.wildfly.common:wildfly-common:1.5.4.Final',
  'org.wildfly.client:wildfly-client-config:1.0.1.Final',
  ...jars('io.smallrye.common', '2.6.0', 'smallrye-common-annotation', 'smallrye-common-constraint', 'smallrye-common-cpu', 'smallrye-common-function'),
  'jakarta.annotation:jakarta.annotation-api:2.1.1',
];
const GRPC = [
  ...jars('io.grpc', '1.86.0', 'grpc-api', 'grpc-context', 'grpc-core', 'grpc-inprocess', 'grpc-netty-shaded', 'grpc-okhttp', 'grpc-protobuf', 'grpc-protobuf-lite', 'grpc-services', 'grpc-stub', 'grpc-util'),
  ...jars('com.google.protobuf', '3.25.9', 'protobuf-java', 'protobuf-java-util'),
  'com.google.api.grpc:proto-google-common-protos:2.64.1',
  'com.google.guava:guava:33.7.2-android',
  'com.google.guava:failureaccess:1.0.3',
  'com.google.code.findbugs:jsr305:3.0.2',
  'com.google.code.gson:gson:2.15.0',
  'com.google.errorprone:error_prone_annotations:2.51.0',
  'com.google.android:annotations:4.1.1.4',
  'io.perfmark:perfmark-api:0.27.0',
];

const netty = (version, ...more) =>
  jars('io.netty', version, 'netty-buffer', 'netty-codec-dns', 'netty-codec-http', 'netty-codec-http2', 'netty-codec-socks', 'netty-common', 'netty-handler', 'netty-handler-proxy', 'netty-resolver', 'netty-resolver-dns', 'netty-transport', 'netty-transport-native-unix-common', ...more);
/** The oldest that Reactor Netty has these classes in is from 2020, and still what Spring Boot 2 comes with. */
const WEBFLUX_5 = [
  ...jars('org.springframework', '5.3.39', 'spring-beans', 'spring-context', 'spring-core', 'spring-jcl', 'spring-web', 'spring-webflux'),
  ...jars('io.projectreactor.netty', '1.0.48', 'reactor-netty-core', 'reactor-netty-http'),
  ...netty('4.1.112.Final', 'netty-codec'),
  'io.projectreactor:reactor-core:3.4.41',
  'org.reactivestreams:reactive-streams:1.0.4',
];
const WEBFLUX_7 = [
  ...jars('org.springframework', '7.1.1', 'spring-beans', 'spring-context', 'spring-core', 'spring-web', 'spring-webflux'),
  ...jars('io.projectreactor.netty', '1.4.1', 'reactor-netty-core', 'reactor-netty-http'),
  ...netty('4.2.22.Final', 'netty-codec-base', 'netty-codec-compression'),
  ...jars('io.micrometer', '1.18.1', 'micrometer-commons', 'micrometer-observation'),
  'io.projectreactor:reactor-core:3.9.1',
  'org.reactivestreams:reactive-streams:1.0.4',
  'org.jspecify:jspecify:1.0.1',
  'commons-logging:commons-logging:1.3.5',
];
/** From 4.5 on Vert.x has all that the cases need. Version 5 is the first one with this Netty. */
const vertx = (version) => [...jars('io.vertx', version, 'vertx-auth-common', 'vertx-core', 'vertx-uri-template', 'vertx-web-client', 'vertx-web-common'), 'com.fasterxml.jackson.core:jackson-core:2.21.9'];
const VERTX_4 = [...vertx('4.5.38'), ...netty('4.1.142.Final', 'netty-codec')];
const VERTX_5 = [...vertx('5.2.5'), 'io.vertx:vertx-core-logging:5.2.5', ...netty('4.2.22.Final', 'netty-codec-base', 'netty-codec-compression')];
const AWS = jars('software.amazon.awssdk', '2.61.7', 'annotations', 'http-client-spi', 'metrics-spi', 'netty-nio-client', 'utils');
const REACTIVE = ['org.reactivestreams:reactive-streams:1.0.4', 'org.slf4j:slf4j-api:2.0.20'];
/** Other clients that are built on Netty, in the versions for Java 8. */
const NETTY_4_1 = [
  ...AWS,
  ...jars('org.asynchttpclient', '2.12.4', 'async-http-client', 'async-http-client-netty-utils'),
  'com.typesafe.netty:netty-reactive-streams:2.0.4',
  'com.sun.activation:jakarta.activation:1.2.2',
  ...netty('4.1.142.Final', 'netty-codec', 'netty-transport-classes-epoll', 'netty-transport-classes-kqueue'),
  ...REACTIVE,
];
/** And in those from Java 17 on. */
const NETTY_4_2 = [
  ...AWS,
  'org.asynchttpclient:async-http-client:3.0.15',
  ...netty('4.2.22.Final', 'netty-codec-base', 'netty-codec-compression', 'netty-transport-classes-epoll', 'netty-transport-classes-kqueue'),
  ...REACTIVE,
];
/** Its cases are for both versions. The JDK for the build may be too old to read the classes of version 5, which is for Java 25. */
const micronaut = (version, ...more) => [
  ...jars('io.micronaut', version, 'micronaut-aop', 'micronaut-buffer-netty', 'micronaut-context', 'micronaut-context-propagation', 'micronaut-core', 'micronaut-core-reactive', 'micronaut-discovery-core', 'micronaut-http', 'micronaut-http-client', 'micronaut-http-client-core', 'micronaut-http-netty', 'micronaut-inject', 'micronaut-jackson-core', 'micronaut-jackson-databind', 'micronaut-json-core', 'micronaut-websocket', ...more),
  ...netty('4.2.22.Final', 'netty-codec-base', 'netty-codec-compression'),
  'jakarta.annotation:jakarta.annotation-api:2.1.1',
  'jakarta.inject:jakarta.inject-api:2.0.1',
  'org.jspecify:jspecify:1.0.1',
  ...REACTIVE,
];
const MICRONAUT_4 = [
  ...micronaut('4.10.38'),
  'io.projectreactor:reactor-core:3.7.12',
  ...jars('com.fasterxml.jackson.core', '2.21.7', 'jackson-core', 'jackson-databind'),
  ...jars('com.fasterxml.jackson.datatype', '2.21.7', 'jackson-datatype-jdk8', 'jackson-datatype-jsr310'),
  'com.fasterxml.jackson.core:jackson-annotations:2.22',
];
const MICRONAUT_5 = [
  ...micronaut('5.3.3', 'micronaut-retry'),
  'io.projectreactor:reactor-core:3.8.8',
  ...jars('tools.jackson.core', '3.3.1', 'jackson-core', 'jackson-databind'),
  'com.fasterxml.jackson.core:jackson-annotations:2.23',
];

/** Several apps, since only one version of a library can be in each: what they have, and which of the classes. */
const APPS = {
  javax: { jars: [...OKHTTP_4, ...COROUTINES_7, ...APACHE_4, ...APACHE_5, ...TOMCAT_9, ...JETTY_9], classes: ['main', 'java11', 'javax'] },
  // From Java 17 on.
  jakarta: { jars: [...OKHTTP_5, ...COROUTINES_10, ...APACHE_5, ...TOMCAT_11, ...JETTY_12, ...UNDERTOW_2], classes: ['main', 'java11', 'jakarta'] },
  okhttp3: { jars: OKHTTP_3, classes: ['main'] },
  grpc: { jars: [...OKHTTP_4, ...GRPC], classes: ['main', 'grpc'] },
  webflux5: { jars: [...OKHTTP_4, ...COROUTINES_7, ...APACHE_4, ...APACHE_5, ...WEBFLUX_5], classes: ['main', 'webflux5'] },
  // From Java 17 on.
  webflux7: { jars: [...OKHTTP_4, ...COROUTINES_7, ...APACHE_4, ...APACHE_5, ...WEBFLUX_7], classes: ['main', 'webflux7'] },
  netty41: { jars: [...OKHTTP_4, ...COROUTINES_7, ...APACHE_4, ...APACHE_5, ...TOMCAT_9, ...JETTY_9, ...NETTY_4_1], classes: ['main', 'javax', 'netty', 'aws', 'ahc2'] },
  // From Java 11 on.
  netty42: { jars: [...OKHTTP_4, ...COROUTINES_7, ...APACHE_4, ...APACHE_5, ...TOMCAT_9, ...JETTY_9, ...NETTY_4_2], classes: ['main', 'javax', 'netty', 'aws', 'ahc3'] },
  // From Java 17 on.
  micronaut4: { jars: [...OKHTTP_4, ...COROUTINES_7, ...APACHE_4, ...APACHE_5, ...TOMCAT_9, ...JETTY_9, ...MICRONAUT_4], classes: ['main', 'javax', 'micronaut'] },
  // From Java 25 on.
  micronaut5: { jars: [...OKHTTP_4, ...COROUTINES_7, ...APACHE_4, ...APACHE_5, ...TOMCAT_9, ...JETTY_9, ...MICRONAUT_5], classes: ['main', 'javax', 'micronaut'] },
  vertx4: { jars: [...OKHTTP_4, ...COROUTINES_7, ...APACHE_4, ...APACHE_5, ...VERTX_4], classes: ['main', 'vertx4'] },
  // From Java 11 on.
  vertx5: { jars: [...OKHTTP_4, ...COROUTINES_7, ...APACHE_4, ...APACHE_5, ...VERTX_5], classes: ['main', 'vertx5'] },
};

const MAVEN = 'https://repo.maven.apache.org/maven2';

/** Maven Central answers 429 to an address that asks for too much at once, and the jobs of CI share some. So only a few at a time. */
const waiting = [];
let busy = 0;
async function inTurn(job) {
  if (busy === 8) await new Promise((resolve) => waiting.push(resolve));
  else busy++;
  try {
    return await job();
  } finally {
    if (waiting.length) waiting.shift()();
    else busy--;
  }
}

/** `kind`: what comes after the version in the name of the file. */
async function fetched(jar, kind = '.jar') {
  const [group, name, version] = jar.split(':');
  const file = path.join(cache, `${name}-${version}${kind}`);
  return fs.existsSync(file) ? file : inTurn(() => download(group, name, version, kind, file));
}

async function download(group, name, version, kind, file) {
  if (fs.existsSync(file)) return file;
  const url = `${MAVEN}/${group.replaceAll('.', '/')}/${name}/${version}/${name}-${version}${kind}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw Object.assign(new Error(`${url}: ${response.status}`), { isBusy: response.status === 429 || response.status >= 500 });
      const part = `${file}.${process.pid}`;
      fs.writeFileSync(part, Buffer.from(await response.arrayBuffer()), { mode: 0o755 });
      fs.renameSync(part, file);
      return file;
    } catch (error) {
      if (attempt === (error.isBusy ? 10 : 3)) throw error;
      // Up to three minutes in all.
      if (error.isBusy) await new Promise((resolve) => setTimeout(resolve, 2000 * attempt * (1 + Math.random())));
    }
  }
}

function run(file, args) {
  const { JAVA_TOOL_OPTIONS, JDK_JAVAC_OPTIONS, ...env } = process.env;
  const child = spawn(file, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (text) => (output += text));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(output) : reject(new Error(`${file} ${args.join(' ')}\n${output}`))));
  });
}

const filesIn = (folder) => fs.readdirSync(folder).flatMap((name) => (fs.statSync(path.join(folder, name)).isDirectory() ? filesIn(path.join(folder, name)) : [path.join(folder, name)]));

async function protoc(to) {
  const system = { linux: 'linux', darwin: 'osx', win32: 'windows' }[process.platform];
  const kind = `-${system}-${process.arch === 'arm64' && system !== 'windows' ? 'aarch_64' : 'x86_64'}.exe`;
  const [compiler, plugin] = await Promise.all([fetched('com.google.protobuf:protoc:3.25.9', kind), fetched('io.grpc:protoc-gen-grpc-java:1.86.0', kind)]);
  fs.mkdirSync(to, { recursive: true });
  await run(compiler, [`--plugin=protoc-gen-grpc-java=${plugin}`, `--java_out=${to}`, `--grpc-java_out=${to}`, '-I', path.join(here, '..'), 'shop.proto']);
}

const jdk = (program) => (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', program) : program);

/** Resolves with the arguments of `java` for each app. */
export async function build() {
  fs.mkdirSync(cache, { recursive: true });
  const all = [...new Set(Object.values(APPS).flatMap((app) => app.jars))];
  const files = new Map(await Promise.all(all.map(async (jar) => [jar, await fetched(jar)])));
  const pathOf = (list) => list.map((jar) => files.get(jar)).join(path.delimiter);

  fs.rmSync(bin, { recursive: true, force: true });
  const classes = (name) => path.join(bin, name);
  const compile = (name, release, sources, list, ...others) =>
    run(jdk('javac'), ['--release', String(release), '-Xlint:-options', '-g', '-encoding', 'UTF-8', '-d', classes(name), '-cp', [pathOf(list), ...others.map((other) => path.resolve(bin, other))].join(path.delimiter), ...sources.flatMap(filesIn)]);
  const source = (name) => path.join(here, 'src', name, 'java');
  // The same app for the new names of the packages.
  const jakarta = path.join(bin, 'sources', 'jakarta');
  fs.mkdirSync(jakarta, { recursive: true });
  for (const [from, to] of [['Servlets', 'Servlets'], ['Tomcat9', 'Tomcat11']]) {
    const text = fs.readFileSync(path.join(source('javax'), 'shop', `${from}.java`), 'utf8');
    fs.writeFileSync(path.join(jakarta, `${to}.java`), text.replaceAll('javax.servlet', 'jakarta.servlet').replaceAll(from, to));
  }
  const generated = path.join(bin, 'sources', 'grpc');
  // For a server with TLS.
  const keys = path.join(bin, 'keys.p12');
  const certificate = run(jdk('keytool'), ['-genkeypair', '-alias', 'app', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '3650', '-dname', 'CN=localhost', '-ext', 'san=dns:localhost', '-storetype', 'PKCS12', '-keystore', keys, '-storepass', 'netbridge']);
  await Promise.all([protoc(generated), certificate, compile('main', 8, [source('main')], [...OKHTTP_4, ...COROUTINES_7, ...APACHE_4, ...APACHE_5])]);
  await Promise.all([
    compile('faults', 8, [source('faults')], [], CORE),
    compile('java11', 11, [source('java11')], [], 'main'),
    compile('javax', 8, [source('javax')], APPS.javax.jars, 'main').then(() => Promise.all([
      compile('netty', 8, [source('netty')], NETTY_4_1, 'main', 'javax'),
      compile('aws', 8, [source('aws')], NETTY_4_1, 'main', 'javax'),
      compile('ahc2', 8, [source('ahc')], NETTY_4_1, 'main', 'javax'),
      compile('ahc3', 11, [source('ahc')], NETTY_4_2, 'main', 'javax'),
      compile('micronaut', 17, [source('micronaut')], MICRONAUT_4, 'main', 'javax'),
    ])),
    compile('jakarta', 17, [source('jakarta'), jakarta], [...TOMCAT_11, ...JETTY_12, ...UNDERTOW_2], 'main'),
    compile('grpc', 8, [source('grpc'), generated], GRPC, 'main'),
    compile('webflux5', 8, [source('webflux')], WEBFLUX_5, 'main'),
    compile('webflux7', 17, [source('webflux')], WEBFLUX_7, 'main'),
    compile('vertx4', 8, [source('vertx')], VERTX_4, 'main'),
    compile('vertx5', 11, [source('vertx')], VERTX_5, 'main'),
  ]);
  const weaver = ['-cp', [classes('faults'), CORE].join(path.delimiter), 'shop.FaultWeaver', CORE];
  const apps = Object.entries(APPS).map(([name, app]) => [name, [`-Dshop.keys=${keys}`, '-cp', [...app.classes.map(classes), pathOf(app.jars)].join(path.delimiter)]]);
  return { weaver, ...Object.fromEntries(apps) };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await build(), null, 2));
