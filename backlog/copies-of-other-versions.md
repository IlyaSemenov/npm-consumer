# Copies of other versions

An application and one of its packages can load different versions of the package under test, such as the latest release next to the packed one.
The `copies` option of `createConsumer` installs only the packed version.

A preliminary design is to also accept an object, as `dependencies` does, that maps the directories to packages:

```ts
await using consumer = await createConsumer({
  fixtures,
  copies: { shared: "my-package-latest" },
})
```

Open questions:

- Whether a value is an alias installed in the user's repository, a result of `pack`, or either.
- How to give a copy its own dependencies when its version declares different ones, and which ranges of the peer dependencies to check.
- How `checkTypes` and `checkDeclarations`, which use the main copy for all modules, should resolve another version.
