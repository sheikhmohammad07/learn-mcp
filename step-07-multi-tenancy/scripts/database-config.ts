import { readFile } from "node:fs/promises";

export async function readSettingNames(prefix: string): Promise<string[]> {
  const names = new Set(Object.keys(process.env).filter((name) => name.startsWith(prefix)));
  try {
    const file = await readFile(new URL("../.migration.vars", import.meta.url), "utf8");
    for (const line of file.split(/\r?\n/)) {
      const equals = line.indexOf("=");
      if (equals > 0) {
        const name = line.slice(0, equals).trim();
        if (name.startsWith(prefix)) names.add(name);
      }
    }
  } catch {
    // A missing optional vars file is diagnosed when a required setting is read.
  }
  return [...names];
}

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
