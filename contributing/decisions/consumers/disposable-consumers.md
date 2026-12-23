# Disposable consumers

`createConsumer` returns a consumer with `dispose` and `Symbol.asyncDispose`:

```ts
beforeAll(async () => {
  consumer = await createConsumer({ fixtures })
})

afterAll(() => consumer?.dispose())
```

The alternative is a function that creates a consumer, passes it to a callback, and removes it afterwards:

```ts
test("package", () =>
  withConsumer({ fixtures }, async consumer => {
    await consumer.checkDeclarations()
    await consumer.run("node", ["main.ts"])
  }))
```

It cannot forget to remove the consumer.
But a consumer usually serves several tests, such as one for each compiler and runtime, and a callback would force them into one test or create a consumer for each.
`await using` gives the same guarantee to a single test.
