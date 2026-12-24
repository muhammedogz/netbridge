/**
 * How Java is made to load our agent: by an option in JAVA_TOOL_OPTIONS, which
 * every JVM reads. It ends with an error if there is no such file, so the
 * variable stays as it is then. And it prints the variable to stderr when it
 * starts, which nobody can turn off.
 */
import * as fs from 'fs';
import * as path from 'path';

const AGENT = 'netbridge-agent.jar';
/** One option. A quote can begin anywhere in it, and there is no way to escape one. */
const OPTION = /(?:"[^"]*"|'[^']*'|[^\s"'])+/g;

/** The option for the agent in `dist`. There is none if netbridge was built on a machine without a JDK. */
export function javaAgent(dist: string): string | undefined {
  const file = path.join(dist, 'agents', 'java', AGENT);
  // Behind such a sign the JVM looks for what the agent is told.
  if (file.includes('=') || !fs.existsSync(file)) return undefined;
  const option = `-javaagent:${file}`;
  return /[\s"']/.test(option) ? `"${option.replaceAll('"', `"'"'"`)}"` : option;
}

const isAgent = (option: string) => /^-javaagent:/.test(option.replace(/["']/g, '')) && /[\\/]netbridge-agent\.jar$/.test(option.replace(/["']/g, ''));

/** Whether a value of JAVA_TOOL_OPTIONS has an agent in it, of any version of netbridge. */
export const hasJavaAgent = (value: string): boolean => (value.match(OPTION) ?? []).some(isAgent);

/** JAVA_TOOL_OPTIONS with `agent` in front, in place of the one of a netbridge that this one runs under. */
export function javaOptions(agent: string | undefined, value = ''): string | undefined {
  const others = hasJavaAgent(value) ? value.match(OPTION)!.filter((option) => !isAgent(option)).join(' ') : value;
  return [agent, others].filter(Boolean).join(' ') || undefined;
}
