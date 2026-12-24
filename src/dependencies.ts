import { existsSync } from "node:fs"
import { mkdir, realpath, symlink } from "node:fs/promises"
import { dirname, join } from "node:path"

import { satisfies, validRange } from "semver"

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
  /** Peer dependencies that may be missing. */
  optionalPeers: string[]
  /** Version specifiers of every package that the manifest declares, including optional peers. */
  specifiers: Map<string, string>
}

/** Returns the dependencies that a manifest declares, each in one group. */
export function getDeclaredDependencies(manifest: PackageManifest): DeclaredDependencies {
  const optional = Object.keys(manifest.optionalDependencies ?? {})
  const allPeers = Object.keys(manifest.peerDependencies ?? {})
  // As in npm, `optionalDependencies` take precedence over `dependencies`, and both over `peerDependencies`.
  const regular = Object.keys(manifest.dependencies ?? {}).filter(name => !optional.includes(name))
  const others = new Set([...regular, ...optional])
  const peers = allPeers.filter(name => !others.has(name))
  const isOptional = (name: string) => manifest.peerDependenciesMeta?.[name]?.optional === true
  return {
    regular,
    optional,
    peers: peers.filter(name => !isOptional(name)),
    optionalPeers: peers.filter(isOptional),
    specifiers: new Map(
      Object.entries({
        ...manifest.peerDependencies,
        ...manifest.dependencies,
        ...manifest.optionalDependencies,
      }),
    ),
  }
}

/**
 * Tells whether an installed version fits a specifier of a manifest, such as `^1.0.0` or `npm:original@^1.0.0`.
 *
 * Only version ranges are checked.
 * Other specifiers, such as tags, Git URLs, and `workspace:^`, which other package managers replace when they publish, accept any installed version.
 */
export function fitsSpecifier(version: string, specifier: string): boolean {
  const range = specifier.replace(/^npm:@?[^@]+@?/, "").trim() || "*"
  // npm accepts any prerelease for `*`; other ranges use the prerelease rules of semver.
  if (range === "*" || validRange(range, { loose: true }) === null) return true
  return satisfies(version, range, { loose: true })
}

/** Throws if a linked package has a version that does not fit its specifier in the package that uses it; `advice` ends the message. */
export async function expectFittingVersions(
  packageName: string,
  specifiers: ReadonlyMap<string, string>,
  linked: readonly InstalledPackage[],
  advice = "",
) {
  const conflicts: string[] = []
  for (const { name, directory } of linked) {
    const specifier = specifiers.get(name)
    if (specifier === undefined) continue
    const { version } = await readManifest(directory)
    if (!fitsSpecifier(version, specifier)) {
      conflicts.push(`${name}@${version} does not satisfy ${specifier}`)
    }
  }
  if (conflicts.length > 0) {
    throw new Error(
      `Linked dependency versions do not satisfy the ranges declared by ${packageName}: ${conflicts.join(", ")}.${advice && ` ${advice}`}`,
    )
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
