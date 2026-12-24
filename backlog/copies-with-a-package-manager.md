# Copies with a package manager

`createConsumer` rejects `copies` together with `install`.

Open questions:

- Who installs the dependencies of a copy: the package manager, which can merge copies of the same version into one, or npm-consumer after the installation.
- How a copy finds the same peer dependencies as the main one in each layout of `node_modules`.
