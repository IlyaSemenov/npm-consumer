# Package tests on the sources

The tests of `tests/`, apart from the fixtures of the package test, import npm-consumer by its name, and `paths` of `tests/tsconfig.json` resolves the name to `src/`:

```json
{
  "compilerOptions": {
    "paths": {
      "npm-consumer": ["../src"]
    }
  }
}
```

So these tests see only what `src/index.ts` exports, and only the package test needs a build.
The package test, `tests/package/consumer.package-test.ts`, which the `test:package` script runs after the build, checks the packed npm-consumer with npm-consumer from the sources:

1. The test, which imports the sources, creates a consumer from `tests/package/fixtures/`, where the fixtures import the installed npm-consumer.
2. The test emits the declarations of these fixtures, and type-checks them with the pinned and the minimum TypeScript.
3. On Node.js and on Bun, the fixtures create a consumer of `tiny`, the package in `tests/package/fixtures/tiny/`, and check it with the installed npm-consumer.

A defect of the sources could make this test pass by mistake, so the tests in `src/` check that npm-consumer rejects broken packages.
publint and attw of the build check `package.json` and the resolution of the declarations.

The alternatives:

- All tests of `tests/` on the built package through its real `exports` would check the consumer view without a test of its own.
  But they would need a fresh build before every run, and without one the name resolves to a stale `dist`.
