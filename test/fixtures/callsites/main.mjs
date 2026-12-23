// One call of each kind, one after the other. See lib/api.mjs for the comments.
import { Orders, getJson, viaHttp } from './lib/api.mjs';

async function page() {
  await getJson('helper'); // @helper:1
  await new Orders().latest(); // @method:2
  await viaHttp('http'); // @http:2
  await Promise.all(['list'].map(async (name) => getJson(name))); // @list:1
  await new Promise((resolve) => {
    setTimeout(() => getJson('timer').then(resolve), 5); // @timer:1
  });
}

const settings = () => JSON.stringify([Error.stackTraceLimit, Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')]);
Error.stackTraceLimit = 1;
const before = settings();
await page();
console.log(`[settings] ${settings() === before ? 'as they were' : `${before} became ${settings()}`}`);
