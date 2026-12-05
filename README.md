# angular-zed

angular-zed adds Angular's language server to Zed. It runs `ngserver`, the server that Angular's VS Code extension uses, next to Zed's TypeScript server.

The extension is not ready to install yet.

## What the extension must do

- A fresh `ng new` project works with no settings and no terminal commands.
- The extension installs its own copy of `@angular/language-server`. It never changes your project's dependencies.
- The language server uses the TypeScript and Angular versions that your project installs.
- Diagnostics, completion, hover, and go-to-definition work in `.ts` files, external templates, and inline templates.
- Plain HTML and TypeScript projects behave the same with the extension installed.

[zed-angular](https://github.com/nathansbradshaw/zed-angular) is the Angular extension that Zed lists today. Each of its issues becomes a test or a documented limit in this repo.

## How it works

1. You open a `.ts`, HTML, or Angular file, and Zed asks the extension for the server command.
2. The extension looks for Angular in `angular.json`, `package.json`, and the lockfile. In other projects it starts nothing.
3. The extension installs `@angular/language-server` into its own folder and starts the launcher.
4. The launcher finds the TypeScript and Angular versions in your `node_modules` and starts `ngserver` with them.

[ARCHITECTURE.md](ARCHITECTURE.md) explains each design choice and the limits that Zed and Angular set.

## Status

| Part | Status |
| --- | --- |
| Launcher, in [`launcher/`](launcher) | Done |
| Rust extension that installs and starts the server | Next |
| Angular highlighting from tree-sitter-angular | Planned |
| HTML completion in Angular templates | Planned |

## Development

The tests need Node 24 or later.

```sh
npm test
```

The tests run the launcher against small fake projects. They also run a real `ngserver` session on an `ng new` 22 project. The first run builds that project in `.cache/live`. That run needs network access. On an Apple M1 it takes about 17 seconds.

## License

[MIT](LICENSE)
