/**
 * Makes a small project of React Native or Expo, for the tests with the real Metro:
 *   node project.mjs react-native 0.89 <folder>
 *   node project.mjs expo 58 <folder>
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const [kind, version, folder] = process.argv.slice(2);
const isExpo = kind === 'expo';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIBRARIES = ['axios', '@tanstack/react-query', '@apollo/client', 'graphql', 'rxjs'];

/** The command line has versions of its own, and each goes with some of React Native. */
const CLI = { '0.76': '15', '0.89': '21' };

const write = (name, text) => {
  fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
  fs.writeFileSync(path.join(folder, name), text);
};
// Nothing here is built for a phone, so no package has to run its scripts.
const run = (...command) => execFileSync(command[0], command.slice(1), {
  cwd: folder, stdio: 'inherit', env: { ...process.env, npm_config_ignore_scripts: 'true', npm_config_legacy_peer_deps: String(isExpo) },
});

write('package.json', JSON.stringify({ name: 'shop', version: '1.0.0', private: true, main: isExpo ? 'expo-router/entry' : 'main.js' }));
write('main.js', `${isExpo ? "require('expo'); " : ''}require('react-native'); require('./libraries');${isExpo ? " require('./expo');" : ''} require('./calls');\n`);
for (const file of ['calls.js', 'libraries.js', ...(isExpo ? ['expo.js'] : [])]) fs.copyFileSync(path.join(HERE, file), path.join(folder, file));

if (isExpo) {
  write('app.json', JSON.stringify({ expo: { name: 'shop', slug: 'shop', scheme: 'shop', web: { output: 'server', bundler: 'metro' }, plugins: ['expo-router'] } }));
  write('app/index.js', 'export default () => null;\n');
  write('app/api/orders+api.js', `export async function GET() {
  const res = await fetch(\`\${process.env.ORIGIN}/json?n=api\`);
  return Response.json({ from: 'api', data: await res.json() });
}
`);
  run('npm', 'install', `expo@${version}`, ...LIBRARIES);
  // Expo knows which versions of these belong to its own.
  run('npx', 'expo', 'install', 'react', 'react-dom', 'react-native', 'expo-router', 'expo-constants', 'expo-linking', 'react-native-safe-area-context', 'react-native-screens');
} else {
  write('metro.config.js', "module.exports = require('@react-native/metro-config').getDefaultConfig(__dirname);\n");
  write('babel.config.js', "module.exports = { presets: ['module:@react-native/babel-preset'] };\n");
  run('npm', 'install', `react-native@${version}`, `@react-native/metro-config@${version}`, `@react-native/babel-preset@${version}`,
    `@react-native/community-cli-plugin@${version}`, `@react-native-community/cli@${CLI[version] ?? 'latest'}`, '@babel/core', '@babel/runtime', ...LIBRARIES);
}
