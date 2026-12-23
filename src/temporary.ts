import { existsSync } from "node:fs"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

/** Creates a temporary directory where Node.js finds no packages, and returns its real path, which compilers and bundlers report. */
export async function createTemporaryDirectory(): Promise<string> {
  const parent = await realpath(tmpdir())
  for (let dir = parent; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules"))) {
      throw new Error(
        `The temporary directory ${parent} can resolve the packages of ${join(dir, "node_modules")}: set TMPDIR to a directory outside of ${dir}.`,
      )
    }
    if (dir === dirname(dir)) break
  }
  return mkdtemp(join(parent, "npm-consumer-"))
}

/** Removes a temporary directory; does nothing if it does not exist. */
export async function removeTemporaryDirectory(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
}
