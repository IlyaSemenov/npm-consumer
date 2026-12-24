import { existsSync } from "node:fs"
import { cp, mkdir } from "node:fs/promises"
import { join } from "node:path"

import type { PackageCopy, PackageVersion } from "./copies"
import {
  expectFittingVersions,
  findInstalled,
  fitsSpecifier,
  getDeclaredDependencies,
  type InstalledPackage,
  link,
  resolveInstalled,
} from "./dependencies"
import { completeAll } from "./files"
import { extract, readManifest, type Tarball } from "./pack"

/** Returns the installed regular and optional dependencies of a package in `from`, without the optional ones that are missing. */
async function resolveInnerDependencies(
  { regular, optional }: { regular: string[]; optional: string[] },
  from: string,
): Promise<InstalledPackage[]> {
  const inner: InstalledPackage[] = []
  for (const name of regular) {
    inner.push({ name, directory: await resolveInstalled(name, [from]) })
  }
  for (const name of optional) {
    const directory = await findInstalled(name, [from])
    if (directory !== undefined) inner.push({ name, directory })
  }
  return inner
}

/**
 * Returns the packages to link for a copy: `inner` ones for its own `node_modules`, and `peers` for the one that contains the copy.
 *
 * A regular or an optional dependency comes from `own`, the packages that the user listed, if it fits there.
 * Otherwise, it is the one installed for the version.
 *
 * A peer dependency comes from `own` or `shared`, the packages that the consumer has, and must fit.
 * If the consumer lacks it, a required one is the one installed for the version, and an optional one is left out.
 */
async function resolveCopyDependencies(
  { manifest, directory }: PackageVersion,
  { own, shared }: { own: readonly InstalledPackage[]; shared: readonly InstalledPackage[] },
): Promise<{ inner: InstalledPackage[]; peers: InstalledPackage[] }> {
  const { regular, optional, peers, optionalPeers, specifiers } = getDeclaredDependencies(manifest)

  const fitting: InstalledPackage[] = []
  for (const name of [...regular, ...optional]) {
    const item = own.find(item => item.name === name)
    if (!item) continue
    const { version } = await readManifest(item.directory)
    if (fitsSpecifier(version, specifiers.get(name)!)) fitting.push(item)
  }
  const isMissing = (name: string) => !fitting.some(item => item.name === name)
  const inner = [
    ...fitting,
    ...(await resolveInnerDependencies(
      { regular: regular.filter(isMissing), optional: optional.filter(isMissing) },
      directory,
    )),
  ]

  const findAvailable = (name: string) => [...own, ...shared].find(item => item.name === name)
  const beside = [...peers, ...optionalPeers].flatMap(name => findAvailable(name) ?? [])
  for (const name of peers.filter(name => !findAvailable(name))) {
    beside.push({ name, directory: await resolveInstalled(name, [directory]) })
  }
  await expectFittingVersions(`${manifest.name}@${manifest.version}`, specifiers, [
    ...inner,
    ...beside,
  ])
  return { inner, peers: beside }
}

/** Puts the files of a package into `node_modules` of `parent`, and links its `inner` dependencies inside of it. */
async function placePackage(
  { manifest: { name }, directory, path }: PackageVersion,
  inner: InstalledPackage[],
  parent: string,
): Promise<InstalledPackage> {
  const target = join(parent, "node_modules", name)
  await mkdir(target, { recursive: true })
  if (path === undefined) {
    // `inner` has the dependencies that are installed inside of the package.
    const modules = join(directory, "node_modules")
    await cp(directory, target, {
      recursive: true,
      dereference: true,
      filter: source => source !== modules,
    })
  } else {
    await extract(path, target)
  }
  // The tarball can contain bundled dependencies, which take precedence.
  const missing = inner.filter(item => !existsSync(join(target, "node_modules", item.name)))
  await completeAll(missing.map(item => link(item, target)))
  return { name, directory: target }
}

/**
 * Extracts the package under test, and links the packages of the repository.
 *
 * contributing/decisions/consumers/linked-dependencies-by-default.md weighs installing them.
 * The package is in `node_modules` of `main`, above the project, whose own dependencies the package cannot import.
 * Beside the package are its required peer dependencies and those of its dependencies that `own` lists, for the project to import them too.
 * Its other regular and optional dependencies are in its own `node_modules`, where the project cannot import them.
 *
 * Each additional copy is in a directory of its own under `root`, outside of `main`, and linked into its directory of the project.
 * Node.js and Bun resolve imports from real paths, so a copy can import only the packages linked for it.
 */
export async function linkPackages(options: {
  root: string
  main: string
  dir: string
  tarball: Tarball | undefined
  own: InstalledPackage[]
  copies: PackageCopy[]
}): Promise<InstalledPackage[]> {
  const { root, main, dir, tarball, own, copies } = options
  /** Peer dependencies, which the package shares with the project. */
  const shared: InstalledPackage[] = []
  /** Dependencies of the package alone. */
  let inner: InstalledPackage[] = []
  let declared: ReturnType<typeof getDeclaredDependencies> | undefined
  if (tarball) {
    const { manifest } = tarball
    declared = getDeclaredDependencies(manifest)
    const isInherited = (name: string) => !own.some(item => item.name === name)
    inner = await resolveInnerDependencies(
      {
        regular: declared.regular.filter(isInherited),
        optional: declared.optional.filter(isInherited),
      },
      tarball.directory,
    )
    for (const name of declared.peers.filter(isInherited)) {
      shared.push({ name, directory: await resolveInstalled(name, [tarball.directory]) })
    }
    await expectFittingVersions(
      manifest.name,
      declared.specifiers,
      [...inner, ...shared, ...own],
      // `install` cannot be combined with copies.
      copies.length === 0
        ? "To test an unsupported peer dependency, pass an install command that accepts it."
        : undefined,
    )
    const resolved = await Promise.all(
      copies.map(async ({ directory, version }) => ({
        directory,
        version,
        ...(await resolveCopyDependencies(version, { own, shared })),
      })),
    )
    await completeAll([
      placePackage(tarball, inner, main),
      ...resolved.map(async (copy, index) => {
        const parent = join(root, "copies", String(index + 1))
        const placed = await placePackage(copy.version, copy.inner, parent)
        await completeAll(copy.peers.map(item => link(item, parent)))
        await link(placed, copy.directory)
      }),
    ])
  }
  await completeAll([
    ...shared.map(item => link(item, main)),
    ...own.map(item => link(item, declared?.specifiers.has(item.name) ? main : dir)),
  ])
  return [...inner, ...shared, ...own]
}
