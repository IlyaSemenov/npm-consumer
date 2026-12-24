import { cp, mkdir, readdir } from "node:fs/promises"
import { basename, join, relative, resolve } from "node:path"

/** Tells whether the absolute `path` is `directory` or is inside of it, comparing the paths without reading the file system. */
export function isWithin(path: string, directory: string): boolean {
  return !/^\.\.(?:[\\/]|$)/.test(relative(directory, path))
}

/** Waits until all operations end, then throws the first error, so that no operation writes files after its caller starts to remove them. */
export async function completeAll(operations: Promise<unknown>[]): Promise<void> {
  const outcomes = await Promise.allSettled(operations)
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason
  }
}

/**
 * Copies the entries of directory `source` into `target`, which may be inside of it, without `node_modules` and the `excluded` paths, which are relative to `source`.
 *
 * Symbolic links are replaced with what they refer to, so that changing the copy never changes the source.
 */
export async function copyDirectory(source: string, target: string, excluded: string[] = []) {
  const entries = await readdir(source)
  // Different spellings of a path, such as with `./`, resolve to the same one.
  const excludedPaths = new Set(excluded.map(path => resolve(source, path)))
  await mkdir(target, { recursive: true })
  await completeAll(
    entries.map(name =>
      cp(join(source, name), join(target, name), {
        recursive: true,
        dereference: true,
        filter: path => basename(path) !== "node_modules" && !excludedPaths.has(resolve(path)),
      }),
    ),
  )
}
