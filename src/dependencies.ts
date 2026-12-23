import { existsSync } from "node:fs"
import { mkdir, realpath, symlink } from "node:fs/promises"
import { dirname, join } from "node:path"

import { type PackageManifest, readManifest } from "./pack"

/** Package installed in the user's repository, for the consumer to use under `name`. */
export interface InstalledPackage {
  name: string
  /** Real path of its directory. */
  directory: string
}

/** Returns the real path of the directory of package `name` that a module in one of the directories `from` would import, or `undefined`. */
export async function findInstalled(name: string, from: string[]): Promise<string | undefined> {
  for (const start of from) {
    for (let dir = start; ; dir = dirname(dir)) {
      const candidate = join(dir, "node_modules", name)
      if (existsSync(join(candidate, "package.json"))) return realpath(candidate)
      if (dir === dirname(dir)) break
    }
  }
  return undefined
}

/** Returns the directory of an installed package as {@link findInstalled} does, throwing if it is not installed. */
export async function resolveInstalled(name: string, from: string[]): Promise<string> {
  const directory = await findInstalled(name, from)
  if (directory === undefined) {
    throw new Error(
      `The package ${name} is not installed: looked for it from ${from.join(" or ")}.`,
    )
  }
  return directory
}

/** Packages that npm installs together with a package. */
interface DeclaredDependencies {
  /** Regular dependencies. */
  regular: string[]
  /** Dependencies that may be missing. */
  optional: string[]
  /** Peer dependencies without the optional ones, which npm does not install by itself. */
  peers: string[]
  /** Every package that the manifest declares, including optional peers. */
  all: Set<string>
}

/** Returns the dependencies that a manifest declares, each in one group. */
export function getDeclaredDependencies(manifest: PackageManifest): DeclaredDependencies {
  const optional = Object.keys(manifest.optionalDependencies ?? {})
  const allPeers = Object.keys(manifest.peerDependencies ?? {})
  // As in npm, `optionalDependencies` take precedence over `dependencies`, and both over `peerDependencies`.
  const regular = Object.keys(manifest.dependencies ?? {}).filter(name => !optional.includes(name))
  const others = new Set([...regular, ...optional])
  return {
    regular,
    optional,
    peers: allPeers.filter(
      name => !others.has(name) && !manifest.peerDependenciesMeta?.[name]?.optional,
    ),
    all: new Set([...regular, ...optional, ...allPeers]),
  }
}

/** Links an installed package into `node_modules` of `directory`. */
export async function link({ name, directory: target }: InstalledPackage, directory: string) {
  const path = join(directory, "node_modules", name)
  await mkdir(dirname(path), { recursive: true })
  await symlink(target, path, "junction")
}

/** Returns the specifier that installs the version of an installed package under its name in the consumer. */
export async function getInstalledSpecifier({ name, directory }: InstalledPackage) {
  const manifest = await readManifest(directory)
  return manifest.name === name ? manifest.version : `npm:${manifest.name}@${manifest.version}`
}
