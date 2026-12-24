import { existsSync } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"

import { resolveInstalled } from "./dependencies"
import { isWithin } from "./files"
import { type PackedPackage, readManifest, type Tarball } from "./pack"

/** Where the package of a copy comes from: its name in the user's repository, a packed package, or `undefined` for the package under test. */
export type CopySource = string | PackedPackage | undefined

/** Files and manifest of a version of the package under test. */
export interface PackageVersion extends Omit<Tarball, "path"> {
  /** Path of the tarball; without it, the files are the installed ones in `directory`. */
  path?: string
}

/** Copy of the package under test, possibly of another version, for the modules of a directory. */
export interface PackageCopy {
  /** Real path of the directory of the consumer. */
  directory: string
  version: PackageVersion
}

/** Returns the sources of the copies by the directories that the user passed in the `copies` option. */
export function getCopySources(
  copies: readonly string[] | Readonly<Record<string, string | PackedPackage>> = [],
): Map<string, CopySource> {
  return new Map<string, CopySource>(
    Array.isArray(copies)
      ? (copies as readonly string[]).map(path => [path, undefined])
      : Object.entries(copies as Readonly<Record<string, string | PackedPackage>>),
  )
}

/**
 * Checks the directories of the copies in the consumer in `dir`, and finds the versions of the package under test for them.
 *
 * It must run before the packages are linked: a directory reached through a link to the user's repository would get the copy there.
 */
export async function resolveCopies(
  sources: ReadonlyMap<string, CopySource>,
  { dir, tarball, repository }: { dir: string; tarball: Tarball; repository: string[] },
): Promise<PackageCopy[]> {
  const { name } = tarball.manifest
  const copies: PackageCopy[] = []
  for (const [directory, source = tarball] of await resolveCopyDirectories(dir, sources, name)) {
    const version = typeof source === "string" ? await findVersion(source, repository) : source
    if (version.manifest.name !== name) {
      throw new TypeError(
        `\`copies\` must list versions of ${name}, the package under test, not ${version.manifest.name}.`,
      )
    }
    copies.push({ directory, version })
  }
  return copies
}

/** Returns the version of a package that the user's repository has installed under `alias`. */
async function findVersion(alias: string, repository: string[]): Promise<PackageVersion> {
  const directory = await resolveInstalled(alias, repository)
  return { directory, manifest: await readManifest(directory) }
}

/**
 * Returns the sources of the copies, keyed by the distinct real paths of their directories in the consumer in `dir`.
 *
 * It rejects directories that are missing or outside of the consumer, and those where a symbolic link would redirect package `name` to another place.
 */
async function resolveCopyDirectories(
  dir: string,
  sources: ReadonlyMap<string, CopySource>,
  name: string,
): Promise<Map<string, CopySource>> {
  const directories = new Map<string, CopySource>()
  for (const [path, source] of sources) {
    const location = resolve(dir, path)
    const exists = existsSync(location)
    // `prepare` can create symbolic links that lead out of the consumer.
    const directory = exists ? await realpath(location) : location
    if (directory === dir || !isWithin(directory, dir)) {
      throw new TypeError(`\`copies\` must list subdirectories of the consumer, not "${path}".`)
    }
    if (!exists || !(await stat(directory)).isDirectory()) {
      throw new Error(`The consumer has no directory "${path}", which \`copies\` lists.`)
    }
    const modules = join(directory, "node_modules")
    // A symbolic link would redirect the copy into another directory, such as one of the user's repository.
    // For a scoped package, the second path is the directory of the scope.
    for (const parent of [modules, dirname(join(modules, name))]) {
      if (existsSync(parent) && (await realpath(parent)) !== parent) {
        throw new Error(
          `The directory "${path}", which \`copies\` lists, must not have a symbolic link at ${parent}.`,
        )
      }
    }
    if (directories.has(directory) && directories.get(directory) !== source) {
      throw new TypeError(`\`copies\` lists different sources for the directory "${path}".`)
    }
    directories.set(directory, source)
  }
  return directories
}
