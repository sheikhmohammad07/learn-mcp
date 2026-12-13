import { readFile } from "node:fs/promises";

export async function readSetting(name: string): Promise<string | undefined> {
  const fromEnvironment = process.env[name];
  if (fromEnvironment) return fromEnvironment;

  try {
    const file = await readFile(new URL("../.migration.vars", import.meta.url), "utf8");
    const line = file.split(/\r?\n/).find((entry) => entry.startsWith(`${name}=`));
    return line?.slice(name.length + 1).trim();
  } catch {
    return undefined;
  }
}

export async function requireSetting(name: string): Promise<string> {
  const value = await readSetting(name);
  if (!value) throw new Error(`${name} is required. Set it in the environment or the git-ignored .migration.vars file.`);
  return value;
}
