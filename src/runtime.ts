/**
 * Bun and Deno load the same preload that Node does. What the capture code
 * has to know about them is in here.
 */
import type { Socket } from 'net';
import * as path from 'path';

/** What Deno wants to be asked about, before it is done. Without a host or a path: about all of them. */
interface Permission {
  name: 'net' | 'read' | 'env' | 'run';
  /** `127.0.0.1:4499` */
  host?: string;
  path?: string;
}

/** Starts a server. For what goes in and comes out see serve.ts. */
export type Serve = (this: unknown, ...args: any[]) => any;

interface Runtime {
  serve?: Serve;
}

interface BunRuntime extends Runtime {
  version: string;
  /** The program that was started. */
  main: string;
  inspect(value: unknown): string;
  semver: { order(a: string, b: string): number };
}

interface DenoRuntime extends Runtime {
  permissions: { querySync(permission: Permission): { state: string } };
}

const globals = globalThis as { Bun?: BunRuntime; Deno?: DenoRuntime };

// By the version, since a library can put an object of that name into Node.
export const bun = process.versions.bun ? globals.Bun : undefined;
export const deno = process.versions.deno ? globals.Deno : undefined;

/**
 * Whether the app may do that. Everywhere but on Deno it may. There it needs a
 * flag, and trying without one throws, or stops to ask the person at the terminal.
 */
export function mayUse(permission: Permission): boolean {
  return !deno || deno.permissions.querySync(permission).state === 'granted';
}

/**
 * Do what has to be done first, such as to connect to the collector. On Deno
 * that waits for the app to run: up to version 2.7 it doesn't start one for as
 * long as a preload has a connection open.
 */
export function atStart(fn: () => void): void {
  if (deno) setTimeout(fn, 0).unref?.();
  else fn();
}

/**
 * Let the process end while this connection is open. Up to version 2.7 Deno
 * forgets that when it is told before the connection is up.
 */
export function inBackground(socket: Socket): void {
  socket.unref();
  if (deno) socket.once('connect', () => socket.unref());
}

/** The folder netbridge runs from. */
export const HOME = __dirname + path.sep;
