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

## Template edits

`ngserver` builds a new Angular compiler after every edit of an external template, and the new compiler resolves every class of the TypeScript program again. The extension lets `ngserver` keep its compiler. After an edit, the compiler analyzes and resolves only the components that use the changed template.

The extension keeps the compiler only when the edit cannot change what the compiler knows about any other class. In every other case `ngserver` builds a new compiler, as it does without the extension. That happens, for example, while the component of the template has an Angular error, and when the edit changes the `<ng-content>` slots of the component. It also happens while any component of the program names a template or a stylesheet that does not exist. An import that resolves to nothing does not turn the change off.

A test client ran 969 steps of editing in 6 projects with the change on and off, under 8 releases of the language service from 17.3 to 22.3. After each step, the diagnostics and the answers to hover, definition, completion, reference, rename, and code action requests were the same. They were the same again in 954 more steps, in 5 of the projects, while each project held files with an import that resolves to nothing.

In a generated workspace whose TypeScript program holds 5,807 files, `ngserver` did 33% less work for an edit followed by a completion list and 39% less while a word was typed. On a busy machine that request took 207 ms with the change and 311 ms without it. The server used 31 MB more memory.

The change applies to `@angular/language-service` 17 to 22, from your project or from the extension. An older release, and a release whose code does not match, loads unchanged.

The change is on by default. To turn it off, set `template_edit_reuse` to `false`. Then run `editor: restart language server`.

```json
{
  "lsp": {
    "angular-language-server": {
      "settings": {
        "template_edit_reuse": false
      }
    }
  }
}
```

[ARCHITECTURE.md](ARCHITECTURE.md#an-edit-of-a-template-keeps-the-compiler) describes the change, why its answers are the same, and how they were compared.

## Template project scope

In some monorepos a `tsconfig.json` at the root has no `files` and no `include`, so it covers every template in the repository. On its own, `ngserver` serves each external template from one TypeScript program that holds the whole repository. The extension serves a template from the project of its component. The template gets a smaller program and the Angular options of its own application or library.

In such a monorepo the first template opens sooner, and an edit costs less, because the program is smaller. In a generated workspace of two applications and two libraries, the program that served an application template went from 5,807 files to 3,252. In two Nx workspaces `ngserver` did 28% to 32% less work to open a template and used 26% to 32% less memory. In a large Angular 22 Nx workspace, a typed word in a template cost `ngserver` 6.78 billion instructions, down from 18.28 billion.

The scope has a cost. Each further application or library with its own config loads its own program. A session across several applications uses more memory and more total work than the one root program did. The first template of each further application waits for its program.

A template whose file name differs from the name of its component, such as `card.html` for `card.component.ts`, gets no scope. It loads the root program next to the programs of the applications. In one run on a generated monorepo, such a template waited 14.5 s for its first diagnostics with the setting on and 2.7 s with it off.

A test client opened a template in each of four projects of that large workspace, one after another. The projects were three applications and one library. Each row gives the wait for the diagnostics of the template and the memory footprint of `ngserver` after the open. Each number is the median of 4 runs.

| Opened | Wait, setting off | Wait, setting on | Memory, setting off | Memory, setting on |
| --- | --- | --- | --- | --- |
| A template of application 1 | 30.3 s | 19.3 s | 2,046 MB | 1,415 MB |
| Then a template of application 2 | 2.8 s | 17.5 s | 2,110 MB | 2,397 MB |
| Then a template of application 3 | 7.0 s | 6.9 s | 2,434 MB | 2,802 MB |
| Then a template of a library | 2.5 s | 6.1 s | 2,490 MB | 2,852 MB |

The config of application 3 includes its templates, so that config serves them on both sides. After the four opens `ngserver` had done 24% more work with the setting on. It had retired 273.4 billion instructions, and 219.8 billion with the setting off.

In a monorepo whose root `tsconfig.json` has `"files": []` or includes no template, the setting changes no answer. `ngserver` already serves each template from the project of its component there, as it does in an `ng new` project.

The setting is on by default. To turn it off, set `template_project_scope` to `false`. Then run `editor: restart language server`.

```json
{
  "lsp": {
    "angular-language-server": {
      "settings": {
        "template_project_scope": false
      }
    }
  }
}
```

The setting does nothing for a template in these cases:

- No `.ts` file has the name of the template, as with `index.html`.
- The project of the component does not type-check template bodies. With that project the template would lose hover, go-to-definition, and diagnostics inside `@if`, `@for`, and `<ng-template>`, so the template stays on the root config. One kind of application is an exception, described below.
- `ngserver_arguments` contains `--tsdk`.

Angular 22 type-checks template bodies unless a config sets `"strictTemplates": false`, and `fullTemplateTypeCheck` no longer turns the check on. Angular 21 and earlier check template bodies when `strictTemplates` or `fullTemplateTypeCheck` is true. A project that does not install `@angular/language-service` gets the language service of Angular 22, which applies the Angular 22 rule and treats a missing `strictTemplates` key as `false` when the project's `@angular/core` is older than 22.

An application that turns the check off can sit below a root config that checks strictly. Zed then already shows the strict check in the external templates of that application, because the root config serves them. The launcher keeps that check and still serves the templates from the application. It tells the language server to check the projects of that one application strictly. Your files and your build stay as they are. The launcher does so only when your config files show all of these:

- The root config checks strictly. In Angular 22 the root config must not set `"strictTemplates": false`. In Angular 21 and earlier it must set `"strictTemplates": true`.
- The root config has no `files` and no `include`. Its `exclude` can name paths, as in `"exclude": ["dist", "node_modules"]`. No entry may contain `*` or `?`. No entry may name the folder of the application, a folder above that folder, or a path inside it. Without an `exclude`, the `outDir` and `declarationDir` of the root config count as its entries.
- No config of the application includes a template. A config with `"files": []` or `"include": ["src/**/*.ts"]` includes none.
- The application does not set `typeCheckHostBindings`. The strict check would report new errors in the host bindings of its TypeScript files.
- The project uses TypeScript 5.6 or later.

The strict check then also covers the inline templates of that application. An inline template gets the check that the root config already gives the external templates. It can show errors that it did not show before. Hover and go-to-definition start to answer inside its `@if`, `@for`, and `<ng-template>`.

In one large Angular 22 workspace, the 111 component files of such an application had no diagnostics with the setting off and none with it on. Hover inside the blocks of their inline templates returned nothing at 57 places with the setting off and at 2 places with it on. The 89 external templates had 216 diagnostics on both sides.

In the TypeScript files of such an application, rename then works through the Angular language server, and find-references also lists the uses inside `@if`, `@for`, and `<ng-template>`. The external templates of the application already have both.

In every other case an application that turns the check off keeps its templates on the root config. To scope such an application too, add `--forceStrictTemplates` to `ngserver_arguments`. The flag turns `strictTemplates` on for every project that the server loads. Your templates then show strict errors in Zed that your build does not report.

A template that stays on the root config loads the same projects as with the setting off. The launcher first reads the `tsconfig.json` of the application and the configs that it extends and references. When they turn the check off, the launcher opens nothing more.

Sometimes the files do not settle the answer. One example is a config that extends a package, as in `"extends": "@acme/tsconfig/base.json"`. Another is an application on Angular 21 or earlier that sets no `strictTemplates` and gets the language service of Angular 22. When such an application stays on the root config, its first template loads the application's project once, before the root program. [ARCHITECTURE.md](ARCHITECTURE.md#a-template-that-loses-the-scope-loads-no-extra-project) lists every case.

After you change `strictTemplates` or `fullTemplateTypeCheck` in a config, or the `files`, `include`, or `exclude` of the root config, restart the language server. [ARCHITECTURE.md](ARCHITECTURE.md#a-setting-serves-a-template-from-the-project-of-its-component) describes how the scope works.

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

The tests run the launcher against small fake projects. They also run real `ngserver` sessions on an `ng new` 22 project and on Angular 21 packages. The first run builds that project in `.cache/live` and installs those packages in `.cache/live-angular21`. That run needs network access. On an Apple M1 the two builds take about 30 seconds.

The query tests build tree-sitter-angular at the commit that `extension.toml` pins, as a native library and as WASM. The first WASM build downloads the WASI SDK into `~/.cache/tree-sitter`.

The templates come from `test/fixtures` of that commit, which the grammar tests too. The tests parse each one and compare its error flag with the tree the grammar recorded. They check rules that must hold in every template, such as every block keyword showing as a keyword and plain text showing no color. They also check the color of chosen spots with the rule that Zed uses when two captures overlap. A template that only this extension needs goes in `tests/queries/fixtures`.

`scripts/zed-sandbox.sh <project> [file[:line[:col]]]` builds the extension and opens a project in Zed Preview on macOS. Zed Preview runs with its own data dir in `/tmp/angular-zed-sandbox`, so your Zed settings and extensions stay as they are. Its first run downloads about 630 MB of build tools for the grammar into `~/.cache/tree-sitter`.

## License

[MIT](LICENSE)
