import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function inside(root: string, file: string) {
  return file === root || file.startsWith(root + path.sep);
}

export async function openCatalogFile(name: string) {
  if (process.platform !== "win32") return open(name, READ_FLAGS);
  // Windows does not enforce O_NOFOLLOW on open. Check the directory
  // entry before and after opening, and require the same regular file.
  const before = await lstat(name, { bigint: true });
  if (!before.isFile()) throw new Error("Invalid catalog file");
  const file = await open(name, constants.O_RDONLY);
  try {
    const current = await lstat(name, { bigint: true });
    const opened = await file.stat({ bigint: true });
    if (!current.isFile() || !opened.isFile() ||
        before.dev !== opened.dev || before.ino !== opened.ino ||
        current.dev !== opened.dev || current.ino !== opened.ino) throw new Error("Invalid catalog file");
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function privateCatalogRoot(configured: string | undefined) {
  if (!configured || !path.isAbsolute(configured)) throw new Error("Missing private catalog");
  const lexical = path.resolve(configured);
  const root = await realpath(configured);
  for (const dir of ["public", ".next/static"]) {
    const sitePath = path.resolve(dir);
    if (inside(sitePath, lexical) || inside(sitePath, root)) throw new Error("Catalog is publicly reachable");
    try {
      if (inside(await realpath(sitePath), root)) throw new Error("Catalog is publicly reachable");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return root;
}
