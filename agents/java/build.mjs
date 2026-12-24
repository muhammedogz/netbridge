/**
 * Builds the agent for Java into dist/agents/java, as part of `pnpm build`.
 * On a machine without a JDK everything else still works, so there it is only
 * left out. In CI, where releases are made, that is an error.
 *
 * It gets two jars: netbridge-agent.jar, which the JVM is told to load, and
 * netbridge-core.jar with all the rest.
 */
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const dist = path.join(root, 'dist', 'agents', 'java');
/** What javac makes. */
const bin = path.join(here, 'bin');

/** ASM, which reads and writes class files. It is the only library in the agent. */
const ASM = {
  name: 'asm-9.11.1-sources.jar',
  url: 'https://repo.maven.apache.org/maven2/org/ow2/asm/asm/9.11.1/asm-9.11.1-sources.jar',
  sha256: '3cfc56ad047260d8ccff50cd55af8922a9c9e2b0439c6eba801dbfaf0870a3ae',
};

/** Resolves with what a program of the JDK printed, or undefined if there is none. */
function run(program, args, cwd = here) {
  const file = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', program) : program;
  // Not with an agent of a netbridge that this build may run under.
  const { JAVA_TOOL_OPTIONS, JDK_JAVAC_OPTIONS, ...env } = process.env;
  const child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (text) => (output += text));
  child.stderr.on('data', (text) => (output += text));
  return new Promise((resolve, reject) => {
    child.on('error', () => resolve(undefined));
    child.on('close', (code) => (code === 0 ? resolve(output) : reject(new Error(`${program} ${args.join(' ')}\n${output}`))));
  });
}

const filesIn = (folder) => fs.readdirSync(folder, { recursive: true }).map((name) => path.join(folder, name)).filter((file) => fs.statSync(file).isFile());

/** Its sources, in a package of ours: an app may have another version of it, and the agent's classes are seen by all. */
async function asm() {
  const cached = path.join(root, 'node_modules', '.cache', 'netbridge', ASM.name);
  const isRight = (data) => createHash('sha256').update(data).digest('hex') === ASM.sha256;
  if (!fs.existsSync(cached) || !isRight(fs.readFileSync(cached))) {
    const response = await fetch(ASM.url);
    const data = Buffer.from(await response.arrayBuffer());
    if (!response.ok || !isRight(data)) throw new Error(`${ASM.url} is not the file it was (${response.status})`);
    fs.mkdirSync(path.dirname(cached), { recursive: true });
    fs.writeFileSync(cached, data);
  }
  const unpacked = path.join(bin, 'asm');
  fs.mkdirSync(unpacked, { recursive: true });
  await run('jar', ['xf', cached], unpacked);
  const sources = filesIn(unpacked).filter((file) => file.endsWith('.java'));
  for (const file of sources) {
    // Java 8 doesn't know that part of @Deprecated.
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('org.objectweb.asm', 'netbridge.asm').replaceAll('(forRemoval = false)', ''));
  }
  // Its license wants to be with the classes too. It is at the top of each file.
  const license = fs.readFileSync(sources.find((file) => file.endsWith('ClassReader.java')), 'utf8').match(/^(\/\/.*\n)+/)[0];
  return { sources, license: license.replace(/^\/\/ ?/gm, '') };
}

/** `release`: the oldest Java that it is for. */
async function javac(release, sources, to, ...more) {
  const list = path.join(bin, `${path.basename(to)}-${release}.txt`);
  fs.writeFileSync(list, sources.map((file) => JSON.stringify(file)).join('\n'));
  await run('javac', ['--release', String(release), '-Xlint:-options', '-g:source,lines', '-encoding', 'UTF-8', '-d', to, ...more, `@${list}`]);
}

async function jar(name, manifest, classes) {
  const file = path.join(bin, `${name}.txt`);
  fs.writeFileSync(file, `${Object.entries(manifest).map(([key, value]) => `${key}: ${value}`).join('\n')}\n`);
  await run('jar', ['cfm', path.join(dist, name), file, '-C', classes, '.']);
}

const version = await run('javac', ['--version']).catch(() => undefined);
if (version === undefined) {
  if (process.env.CI) throw new Error('the agent for Java can only be built with a JDK, of Java 11 or later');
  console.log('There is no JDK (of Java 11 or later) here, so this build of netbridge leaves out apps on Java.');
} else {
  fs.rmSync(bin, { recursive: true, force: true });
  fs.mkdirSync(dist, { recursive: true });
  const [premain, core] = ['premain', 'core'].map((name) => path.join(bin, name));
  const { sources, license } = await asm();
  await Promise.all([
    javac(8, filesIn(path.join(here, 'premain')), premain),
    javac(8, [...filesIn(path.join(here, 'core')), ...sources], core).then(() => javac(9, filesIn(path.join(here, 'core9')), core, '-cp', core)),
  ]);
  // A JVM ends if it can't read this class. So it is one for Java 5, the first that has agents, and leaves the rest be.
  const entry = path.join(premain, 'netbridge', 'Premain.class');
  const code = fs.readFileSync(entry);
  code.writeUInt16BE(49, 6);
  fs.writeFileSync(entry, code);
  fs.mkdirSync(path.join(core, 'META-INF'));
  fs.writeFileSync(path.join(core, 'META-INF', 'LICENSE-asm.txt'), license);
  await Promise.all([
    jar('netbridge-agent.jar', {
      'Premain-Class': 'netbridge.Premain',
      'Boot-Class-Path': 'netbridge-core.jar',
      'Can-Redefine-Classes': 'true',
      'Can-Retransform-Classes': 'true',
    }, premain),
    jar('netbridge-core.jar', { 'Implementation-Title': 'netbridge' }, core),
  ]);
}
