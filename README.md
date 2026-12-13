# angular-zed

angular-zed adds Angular's language server to Zed. It runs `ngserver`, the server that Angular's VS Code extension uses, next to Zed's TypeScript server.

Zed does not list the extension yet. You can install it from this repo as a dev extension.

## What the extension must do

- A fresh `ng new` project works with no settings and no terminal commands.
- The extension installs its own copy of `@angular/language-server`. It never changes your project's dependencies.
- The language server uses the TypeScript and Angular versions that your project installs.
- Diagnostics, completion, hover, and go-to-definition work in `.ts` files, external templates, and inline templates.
- Plain HTML and TypeScript projects behave the same with the extension installed.

[zed-angular](https://github.com/nathansbradshaw/zed-angular) is the Angular extension that Zed lists today. Each of its issues becomes a test or a documented limit in this repo.

## How it works

1. You open a `.ts`, HTML, or Angular file, and Zed asks the extension for the server command.
2. The extension looks for Angular in `angular.json`, `package.json`, and the lockfile. In other projects it starts a server with no features. Zed shows an error when an extension refuses to start one.
3. The extension installs `@angular/language-server` into its own folder and starts the launcher.
4. The launcher finds the TypeScript and Angular versions in your `node_modules` and starts `ngserver` with them.

[ARCHITECTURE.md](ARCHITECTURE.md) explains each design choice and the limits that Zed and Angular set.

## Install as a dev extension

Zed builds the extension with Rust, and it needs Rust from [rustup](https://rustup.rs).

1. Clone this repo.
2. In Zed, run `zed: install dev extension` and pick the repo folder.
3. Open an Angular project.

The first Angular project downloads `@angular/language-server` into the extension's folder. That download needs network access.

Zed uninstalls the Angular extension from its registry when you install this one, because both use the id `angular`. To go back, uninstall this one and install the registry extension again.

## Templates

Files named `*.component.html` or `*.ng.html` open as Angular and get Angular highlighting. Every other `.html` file opens as HTML, including the `app.html` that `ng new` creates. In an Angular project, HTML files still get Angular diagnostics, completion, hover, and go-to-definition. To get Angular highlighting in them, map them to `Angular` with Zed's `file_types` setting.

Inline templates in `.ts` files get Angular highlighting and Tailwind completion with no settings.

Zed starts Tailwind only for a fixed list of languages, and `Angular` is not on it. Add these two settings to get Tailwind completion in Angular files.

```json
{
  "languages": {
    "Angular": { "language_servers": ["...", "tailwindcss-language-server"] }
  },
  "lsp": {
    "tailwindcss-language-server": {
      "settings": { "includeLanguages": { "angular": "html" } }
    }
  }
}
```

Tailwind reads `includeLanguages` only when it starts, so restart Zed after you add them.

## Language server flags

List extra `ngserver` flags in `ngserver_arguments`. Then run `editor: restart language server`.

```json
{
  "lsp": {
    "angular-language-server": {
      "settings": {
        "ngserver_arguments": ["--includeCompletionsForModuleExports", "false"]
      }
    }
  }
}
```

The flags in this example make completion in expressions faster in a large project. On an Nx workspace whose TypeScript program holds 8,393 files, a completion took a median of 1,649 ms without the flags and 1,071 ms with them, over 6 requests each. The flags also turn off two features. Tag completion stops offering a component that the host component does not import yet, and the quick fix that adds the import is gone.

Do not put the flags in `binary.arguments`. Zed replaces the whole command line with that list, and the server does not start.

## Status

| Part | Status |
| --- | --- |
| Launcher, in [`launcher/`](launcher) | Done |
| Rust extension, in [`src/`](src) | Done |
| Angular highlighting, in [`languages/angular/`](languages/angular) | Done |
| Grammar fixes, in a [fork of tree-sitter-angular](https://github.com/moddi3/tree-sitter-angular) | Done |
| HTML completion in Angular templates | Next |

## Development

The tests need Node 24 or later, Rust from rustup, and a C compiler.

```sh
npm ci
npm test
cargo test
```

The tests run the launcher against small fake projects. They also run a real `ngserver` session on an `ng new` 22 project. The first run builds that project in `.cache/live`. That run needs network access. On an Apple M1 it takes about 17 seconds.

The query tests build tree-sitter-angular at the commit that `extension.toml` pins, as a native library and as WASM. The first WASM build downloads the WASI SDK into `~/.cache/tree-sitter`.

The templates come from `test/fixtures` of that commit, which the grammar tests too. The tests parse each one and compare its error flag with the tree the grammar recorded. They check rules that must hold in every template, such as every block keyword showing as a keyword and plain text showing no color. They also check the color of chosen spots with the rule that Zed uses when two captures overlap. A template that only this extension needs goes in `tests/queries/fixtures`.

`scripts/zed-sandbox.sh <project> [file[:line[:col]]]` builds the extension and opens a project in Zed Preview on macOS. Zed Preview runs with its own data dir in `/tmp/angular-zed-sandbox`, so your Zed settings and extensions stay as they are. Its first run downloads about 630 MB of build tools for the grammar into `~/.cache/tree-sitter`.

## License

[MIT](LICENSE)
