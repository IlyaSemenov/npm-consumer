import { mkdir, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { createTemporaryDirectory, removeTemporaryDirectory } from "./temporary"

/** Files by their paths; an object is written as JSON. */
export type Files = Record<string, string | object>

/** Writes files into a directory, creating their directories. */
export async function writeFiles(dir: string, files: Files) {
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, typeof content === "string" ? content : JSON.stringify(content))
  }
}

/** Creates a temporary repository of a package with the compilers of this repository installed. */
export async function createRepository(files: Files) {
  const dir = await createTemporaryDirectory()
  await writeFiles(dir, files)
  await mkdir(join(dir, "node_modules"), { recursive: true })
  for (const name of ["typescript", "typescript-6", "typescript-7.0"]) {
    await symlink(join(import.meta.dir, "../node_modules", name), join(dir, "node_modules", name))
  }
  return { dir, [Symbol.asyncDispose]: () => removeTemporaryDirectory(dir) }
}
