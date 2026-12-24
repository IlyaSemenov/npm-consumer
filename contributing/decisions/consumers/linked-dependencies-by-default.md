# Linked dependencies by default

A consumer project needs the dependencies of the package under test.
By default, `createConsumer` extracts the tarball, and links only the declared dependencies from the `node_modules` of the repository that contains that package; `install` replaces this with a command of a package manager.

The package under test is above the consumer project, whose own dependencies are in a `node_modules` of its own, so that the package under test cannot import what only the fixtures need.
It shares its required peer dependencies with the project, and those of its dependencies that the test lists.
Its other regular and optional dependencies are inside of it, where the project cannot import them.
A hoisted layout, such as the default one of npm, can hide a missing re-export, because TypeScript can name the type through the dependency directly, while the same declaration can fail to emit in a strict layout.

Each directory listed in `copies` has a link to another copy of the package under test, which is outside of the consumer project and of the directory with the main copy, and has links only to its own dependencies.
Putting the copy right into the directory would save the link, but the copy could then import what only the fixtures need, or a peer dependency that only the main copy declares.

A copy of another version that the repository has installed gets the installed files.
Linking the installed directory itself would be simpler, but the copy would then take its peer dependencies from the repository even when the test replaces them, and could import undeclared packages of the repository.
Packing the version again could leave out files that its installation created and that the package does not publish.

Linking needs no network and uses the versions installed in the user's repository.
`createConsumer` compares them with the ranges that the package under test declares, because the tests can pass with a peer dependency outside of its range, although npm refuses to install it.
In a package with two peer dependencies, it was about 4 times faster than a warm `bun install`, 40 times faster than a warm `npm install`, and over 200 times faster than either with an empty cache.

The alternatives:

- Installing by default would also let the package manager check the ranges of transitive dependencies, and use the real layout of `node_modules`.
  But a package without dependencies has nothing to check there, and every other one would pay for the installation in each run, which may also need the registry.
- Adapters for npm, Bun, and pnpm would spare users the command.
  But every layout, registry, and flag would need an option of its own, which the command and the configuration of the package manager already have.

Node.js resolves the imports of a linked dependency from its real path, so it can import undeclared packages of the repository that contains the package under test.
This is accepted, because the dependency is not the package under test.
A tool that also resolves imports from its own directory finds these packages for the package under test too, so testing with such a tool needs `install` to detect an undeclared import.
