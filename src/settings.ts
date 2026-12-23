/**
 * The NETBRIDGE_* settings of this process. Code that runs inside of the app
 * asks for them here: Deno gives out variables only with --allow-env, so there
 * they are the ones in the path of the preload (see handover.ts).
 */
type Settings = Record<string, string | undefined>;

let settings: Settings = process.env;

export function replaceSettings(given: Settings): void {
  settings = given;
}

export function setting(name: `NETBRIDGE_${string}`): string | undefined {
  return settings[name];
}
