# Architecture

The extension runs Angular's own language server next to Zed's TypeScript server. This document explains each design choice and the limits that Zed and Angular set today.

The repo has the launcher, the Rust extension, and the `Angular` language. The HTML server for `Angular` buffers does not exist yet. Each decision below rests on a pinned source line, a prototype, or a measurement taken in December 2026.

## What the extension must do

The extension has to meet these requirements:

- A fresh `ng new` project works with no settings and no terminal commands.
- The extension never writes to your project and never asks you to change its dependencies.
- The Angular language service understands the Angular version of each project it serves.
- Language features cover `.ts` files, external templates, inline templates, and CSS, SCSS, Sass, and Less.
- You can move between a component, its template, and its styles.
- Plain HTML and TypeScript projects behave the same with the extension installed.

[zed-angular](https://github.com/nathansbradshaw/zed-angular) 0.0.7 is the current Angular extension for Zed. Each of its 57 issues becomes a test or a documented limit. The [comparison with zed-angular](#what-changes-from-zed-angular) shows how each part of the design answers them.

## The extension adds servers next to vtsls

The extension adds an Angular language server, an HTML server, and a formatter that you can turn on. Zed's own TypeScript server keeps handling `.ts` files.

```text
.ts buffer       vtsls (Zed built-in, unchanged)
                 angular-language-server     inline templates, decorator fields

HTML buffer      vscode-html-language-server (Zed's HTML extension)
                 angular-language-server     Angular projects only

Angular buffer   angular-language-server
                 angular-html-language-server  formatting off
                 angular-oxfmt                 only when you turn it on
```

`angular-language-server` runs a small Node script, the launcher. The launcher starts `ngserver` from [`@angular/language-server`](https://www.npmjs.com/package/@angular/language-server). `ngserver` is the server that the official VS Code extension runs. It builds its own TypeScript program with the Angular compiler plugin loaded.

Zed starts the server in five steps:

1. You open a `.ts`, HTML, or Angular file in a trusted worktree, and Zed asks the extension for the server command.
2. The Rust code checks the worktree root for Angular. It reads `angular.json`, `package.json`, and the lockfile. If none of them mentions Angular, the extension starts the launcher in idle mode. The idle launcher answers `initialize` with no capabilities. The extension installs nothing for such a worktree.
3. The Rust code installs the pinned `@angular/language-server` into the extension's work dir. It skips the install when `npm_package_installed_version` already reports the pinned version.
4. The Rust code writes the launcher script into the work dir from an embedded copy and returns `node launcher.mjs` with the project root and the work dir.
5. The launcher resolves `@angular/core` and `typescript` from your project and starts `ngserver` as a child process with the right arguments. It then [relays every message](#the-launcher-relays-messages-and-reuses-one-completion-list) between Zed and `ngserver`.

Zed shows "Failed to run angular-language-server" in the status bar when the extension returns an error. A test build that returned an error in a plain project showed that message in Zed Preview 1.32.0. The idle launcher avoids the message. It costs one Node process of about 46 MB.

## A Node launcher reads the installed versions

The Rust side and the launcher each read part of the project. The WASM sandbox sees only the extension's work dir ([`wasm_host.rs` L753-L761](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/extension_host/src/wasm_host.rs#L753-L761)). `worktree.read_text_file` reads only files that Zed indexes ([`lsp_store.rs` L17203-L17210](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/project/src/lsp_store.rs#L17203-L17210)). Zed may leave a gitignored `node_modules` out of that index. The Rust side can therefore rely only on declared versions. A Node process reads the installed versions.

| Fact | Who reads it | From where | What it decides |
|---|---|---|---|
| Is this an Angular worktree | Rust | `angular.json`, root `package.json`, lockfiles | start `ngserver` or the idle launcher |
| Installed `@angular/core` version | launcher | `require.resolve` from the project root | `--angularCoreVersion` |
| Installed `typescript` version | launcher | `require.resolve` from the project root | project TypeScript or the bundled 6.0.3 |
| Installed `@angular/language-service` | launcher | `require.resolve` from the project root | project copy or the bundled one |
| Which tsconfig owns a file | `ngserver` | its own project service | which template features to check |

The Rust side passes two paths to the launcher, the worktree root and the extension's work dir. The launcher turns them into a plan and logs it to the server log before `ngserver` starts:

```ts
type LaunchPlan = {
	angularCore: { version: string; path: string } | null;
	typescript: { version: string; from: "project" | "bundled" };
	languageService: { version: string; from: "project" | "bundled" };
	ngserverArgs: string[];
};
```

Reading the three `package.json` files directly took 0.1 to 0.26 ms in Node, against a 50 ms budget. That test did not time `require.resolve` or Zed's WASM host.

The first plan for this split also carried the package manager, the workspace kind, `inlineStyleLanguage`, and the list of tsconfig files. Nothing can use them. Node resolution already handles npm and pnpm layouts. `ngserver` finds tsconfig files itself. Zed always injects CSS into inline styles, so `inlineStyleLanguage` has no effect on highlighting.

When the launcher cannot start `ngserver`, it answers `initialize` itself and sends one `window/showMessage` that says what to fix. `ngserver` itself prints a stack trace when it cannot resolve TypeScript or the language service ([`banner.ts` L28-L37](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/banner.ts#L28-L37)). zed-angular users hit that crash in [#14](https://github.com/nathansbradshaw/zed-angular/issues/14) and [#92](https://github.com/nathansbradshaw/zed-angular/issues/92).

## The launcher relays messages and reuses one completion list

The launcher runs `ngserver` as a child process and passes every message between Zed and `ngserver` through unchanged, with two exceptions. It adds a missing error message, and it answers some completion requests itself.

`ngserver` handles one message at a time and cannot stop a request that it has started. Zed asks for a new completion list after each typed character and cancels the previous request. `ngserver` drops a cancelled request only while the request still waits in its queue. On an Nx workspace whose TypeScript program holds 8,393 files, one completion after an edit took a median of 1.2 s. The list for the last character waited behind the list for the first one.

### A cancelled request gets its error message

`ngserver` answers a request that Zed cancelled in the queue with error `-32800` ([`session.ts` L135-L149](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/session.ts#L135-L149)). The answer reaches the wire without the `message` field that JSON-RPC requires. The relay adds the field.

### One list serves a whole word

`ngserver` returns every candidate at the cursor as a plain array, and Zed filters the array by the typed letters ([`completions.ts` L25-L86](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/handlers/completions.ts#L25-L86)). The relay keeps the first list that `ngserver` computes for a word. It answers the later requests in that word from the same list. In each item it moves two positions to the cursor: the end of the replaced range, and the position that `completionItem/resolve` reads.

A request that arrives before the first list waits in the relay. When Zed cancels a waiting request, the relay answers the cancel itself. `ngserver` then computes one list for the word, not one list for each character.

A test client typed a seven-character word into a 40 KB template of two Nx workspaces. The table gives the time from the request for the last character to its list, without the relay and with it. Each number is the median of 8 requests.

| TypeScript program | 115 ms for each character | 45 ms for each character |
| --- | --- | --- |
| 7,516 files, Angular 21.2.6 | 1,166 ms and 0.5 ms | 1,293 ms and 700 ms |
| 8,393 files, Angular 22.2.7 | 1,225 ms and 205 ms | 1,037 ms and 1,088 ms |

The first list of a word takes as long as before. A completion with no typing after it took 943 ms and 964 ms in the first workspace, and 1,217 ms and 1,185 ms in the second.

The relay reuses a list only when all of these conditions hold:

- The document is open with language id `html`.
- Every item replaces the word that ends at the cursor, and every item resolves at the cursor.
- No item is a tag name or an attribute name.
- Each edit since the first list added or deleted one identifier character at the end of the word.
- The word is not a keyword of Angular expressions, such as `null`, `this`, or `typeof` ([`lexer.ts` L30-L45](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/packages/compiler/src/expression_parser/lexer.ts#L30-L45)).

A request that fails a condition goes to `ngserver`. The relay also drops the list after any other edit, after any other notification from Zed, and after any `angular/` notification from `ngserver`, such as a project reload.

A test client checked these conditions against `ngserver` 22.3.2. It typed 85 words into 48 template positions and asked `ngserver` for a fresh list after each character. The conditions allow a reused list in 10,222 of the 17,952 steps. The reused list equals the fresh list in 10,169 of them. In the other 53 steps the two lists differ only in `false`, `null`, `true`, and `undefined`. `ngserver` leaves these four out when the word equals a template variable, and the reused list does not follow that. The extension accepts this difference.

The same client found the reason for the third condition. A tag or attribute name selects directives, so the list changes with the typed word. `<input ngModel` adds `[ngModelOptions]` and 16 more items to the list that `<input ngM` gets. With that condition removed, the reused list was wrong in 161 of 3,276 attribute steps in a component that imports `CommonModule` and `FormsModule`. It was wrong in 16 of 1,408 tag steps, at `svg`, `math`, `script`, and `style`.

`ngserver` reads only the document and the position of a completion request. It adds `additionalTextEdits` and `command` only in `completionItem/resolve` ([`completions.ts` L139-L140](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/handlers/completions.ts#L139-L140)). The relay therefore has no rule for trigger characters or for those two fields.

The check has two limits. It ran on language service 22.3.2, and a project that installs an older `@angular/language-service` runs that copy. A file that changes on disk while you type a word does not drop the list, so the list can be stale until the word ends.

The relay is one more Node process. It used 53 to 57 MB of resident memory in 3 runs on `ng new` 22.

### Node caches the server's compiled code

The launcher sets `NODE_COMPILE_CACHE` for `ngserver` to the `compile-cache` directory in the work dir. Node 22.1 and later write compiled code there when the server exits and read it at the next start. An older Node ignores the variable. On `ng new` 22 with Node 26.15.0, a warm cache cut the time from process start to the `initialize` answer from 363 ms (350 to 402) to 211 ms (202 to 224). The first template diagnostic arrived after 1.30 s (1.26 to 1.36), down from 1.48 s (1.46 to 1.55). Each figure is the median and range of 10 runs, and the two sides alternated run by run. The cache took 14 MB.

### `ngserver` keeps its own file watchers

The VS Code extension starts `ngserver` with `--useClientSideFileWatcher` by default. The setting `angular.server.useClientSideFileWatcher` adds the flag, and Angular says that the setting "can significantly improve performance (greater than 10x faster initialization)" in large repositories ([`package.json` L159-L163](https://github.com/angular/angular/blob/5dd2c450a1caaaadb11ccdb9b323b3f152883375/vscode-ng-language-service/package.json#L159-L163)). With the flag, `ngserver` opens no file watchers. It learns about changes on disk only from `workspace/didChangeWatchedFiles` ([`server_host.ts` L66-L151](https://github.com/angular/angular/blob/5dd2c450a1caaaadb11ccdb9b323b3f152883375/vscode-ng-language-service/server/src/server_host.ts#L66-L151)). `ngserver` never asks the editor for these events. The VS Code extension watches `**/tsconfig.json`, `**/*.ts`, `**/*.html`, and `**/package.json` for `ngserver` ([`client.ts` L66-L77](https://github.com/angular/angular/blob/5dd2c450a1caaaadb11ccdb9b323b3f152883375/vscode-ng-language-service/client/src/client.ts#L66-L77)).

The launcher does not pass the flag. A test client opened three templates of two Nx workspaces on macOS. It counted the instructions that the `ngserver` process retired from its start to the first diagnostics, in 3 alternating runs for each side. Each number in the table is the median of 3 runs.

| Template | Without the flag | With the flag | Open files without and with the flag |
|---|---|---|---|
| Angular 22.2.7, program of 8,394 files, first template | 157.3 billion | 155.3 billion | 5,307 and 16 |
| Angular 22.2.7, program of 8,394 files, second template | 148.1 billion | 145.8 billion | 5,307 and 16 |
| Angular 21.2.6, program of 7,618 files | 136.6 billion | 134.5 billion | 4,706 and 16 |

With the flag, `ngserver` had 4,690 to 5,291 fewer open files and did 1.2% to 1.5% less work. The ranges of the two sides did not overlap. Each edit and each completion after it differed between the two sides by 3.6% at most. The wall time to the first diagnostics varied from run to run, and its ranges for the two sides overlapped for every template. Linux and Windows were not measured.

With the flag, `ngserver` would see a branch switch or generated code only if Zed reported the changed files. The relay would also have to register the watched files with Zed for `ngserver`. The flag would save less than 2% of the work to open a template, so the launcher keeps the file watchers of `ngserver`.

## A setting serves a template from the project of its component

tsserver looks for the config of an opened file in every folder above the file. TypeScript 5.6 and later continue the search above a config that does not include the file. `ngserver` registers `.html` as an extra file extension ([`session.ts` L180-L189](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/session.ts#L180-L189)), so a config with no `files` and no `include` includes every template below it. Some monorepos keep such a config at the root. tsserver then builds one program for the whole repository, and `ngserver` serves the template from it. The template is also checked with the Angular options of the root config.

The `template_project_scope` setting changes that. It is off by default, and the launcher then starts `ngserver` with the same command line and the same pipes as before. The extension passes the setting to the launcher in the environment variable `ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE`, so the setting is never an `ngserver` flag. With the setting on, the launcher changes two things.

It loads itself into the `ngserver` process with `--import` and wraps `ProjectService.openClientFile` of the TypeScript that `ngserver` uses. The method has a fourth parameter, `projectRootPath`, which `ngserver` leaves out ([`session.ts` L629](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/session.ts#L629)). tsserver stops the config search at that folder ([`editorServices.ts` L2584-L2633](https://github.com/microsoft/TypeScript/blob/v6.0.3/src/server/editorServices.ts#L2584-L2633)). For a template whose component is open, the wrapper passes the nearest folder that has a `tsconfig.json`. tsserver then finds no config for the template, and `ngserver` uses the project of the `.ts` file with the same name ([`session.ts` L582-L608](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/session.ts#L582-L608)). That is the path an `ng new` project already takes.

The relay keeps that component open. tsserver keeps a project loaded only while an open file belongs to its config ([`editorServices.ts` L4886-L4944](https://github.com/microsoft/TypeScript/blob/v6.0.3/src/server/editorServices.ts#L4886-L4944)), and a template that no config includes keeps none. With the wrapper alone, a file opened from another project closed the template's project, and the next request built it again. The relay therefore opens the component in `ngserver` before the template, with the text on disk, and closes it after the template. Once a second it checks whether the file changed and sends the new text.

### The scope never removes a feature

The project of the component can check less than the root config does. A compiler that does not type-check template bodies gives no hover, no definition, and no diagnostics inside `@if`, `@for`, or `<ng-template>`. Two things decide that, and both changed in Angular 22.

| Language service | The compiler checks template bodies when | Source |
|---|---|---|
| 15.0.0 to 21.2.6 | `strictTemplates` or `fullTemplateTypeCheck` is true | [`compiler.ts` L1040-L1077](https://github.com/angular/angular/blob/v21.2.6/packages/compiler-cli/src/ngtsc/core/src/compiler.ts#L1040-L1077) |
| 22.0.0 to 22.3.2 | `strictTemplates` is not `false` | [`compiler.ts` L1068-L1098](https://github.com/angular/angular/blob/v22.2.7/packages/compiler-cli/src/ngtsc/core/src/compiler.ts#L1068-L1098) |

The language service reads `angularCompilerOptions` along `extends`, where a child config overrides its parents and `extends` can be a list. It then sets `strictTemplates` to true under `--forceStrictTemplates`. From 22.2.0 it also sets `strictTemplates` to false when the key is absent and the project's `@angular/core` is older than 22 ([`language_service.ts` L965-L1022](https://github.com/angular/angular/blob/v22.3.2/packages/language-service/src/language_service.ts#L965-L1022)). The language service is the one that `ngserver` loads. A project without its own `@angular/language-service` gets release 22.3.2, whatever its `@angular/core` is.

The wrapper does not repeat any of that. The language service reports one suggestion among the option diagnostics of a project, "enable `strictTemplates` in `angularCompilerOptions`", with the code -9910001. It reports the suggestion from the options it ended up with, under the negation of the condition in the table ([`language_service.ts` L769-L798](https://github.com/angular/angular/blob/v21.2.6/packages/language-service/src/language_service.ts#L769-L798) and [L906-L935](https://github.com/angular/angular/blob/v22.3.2/packages/language-service/src/language_service.ts#L906-L935)). Release 22.0.0 also reports it when the key is absent, so the wrapper scopes fewer templates there. After tsserver opens the template with the folder, the wrapper asks the project that now serves the template for its option diagnostics. That project is the one `ngserver` picks next, either the config that tsserver returned or the first configured project of the component.

The template keeps the scope when the suggestion is absent. Otherwise the wrapper closes the template in tsserver and opens it again the way `ngserver` asked. It does the same when the project has no Angular language service or when any step throws. It then tells the relay, which closes the component. Later templates under the same folder open the way `ngserver` asked from the start, and the relay holds no component for them, until the server restarts.

### A template that loses the scope loads no extra project

The wrapper can ask a project for its option diagnostics only after tsserver has loaded that project. For a template that then goes back to the root config, the load of its component's project is wasted.

The relay therefore reads the config files before it opens the component. tsserver can serve the component from the `tsconfig.json` of the folder or from any config that this file references, directly or through another reference. The relay reads each of them and merges `angularCompilerOptions` along `extends` the way the language service does. A config overrides the configs it extends, and a later entry of a list overrides an earlier one. When every one of them leaves template bodies unchecked under the table above, the relay opens no component. The wrapper then passes no folder, and tsserver creates the same projects as with the setting off.

The relay decides only what the files settle. In every other case it opens the component, and the wrapper decides after the open:

- An `extends` names a package. The relay follows only a path that starts with `./` or `../` or is absolute, and only when one file matches that path.
- A file is missing, or is not JSON after its comments and trailing commas are removed.
- The files check template bodies. The language service can still turn the check off, as it does for an absent `strictTemplates` key and an `@angular/core` older than 22.
- The language service is release 15, which does not follow a list in `extends`.
- `ngserver_arguments` contains `--forceStrictTemplates`.

A relay that skips a component by mistake only gives up the smaller program. A template whose component Zed has open still passes through the wrapper, which then checks the project of that component as before.

Tests run each case below on a real `ngserver`. They ask for hover and definition inside an `@if` block, and they read from the tsserver log which projects exist. In every case the template answers inside the block. One more test opens the third case with the setting off and with the setting on, and compares the projects that tsserver created.

| `@angular/core` | Language service | Options of the application | Flag | Template is scoped |
|---|---|---|---|---|
| 22.3.2 | 22.3.2 | no `strictTemplates` key | | yes |
| 22.3.2 | 22.3.2 | no `strictTemplates` key, from a package | | yes |
| 22.3.2 | 22.3.2 | `strictTemplates: false` | | no, decided from the config files |
| 22.3.2 | 22.3.2 | `strictTemplates: false` | `--forceStrictTemplates` | yes |
| 22.3.2 | 22.3.2 | `strictTemplates: false`, from a package | | no, decided after the open |
| 22.3.2 | 22.3.2 | `strictTemplates: false`, from a package | `--forceStrictTemplates` | yes |
| 21.2.6 | 21.2.6 | `fullTemplateTypeCheck: true`, `strictTemplates: false` | | yes |
| 21.2.6 | 21.2.6 | `strictTemplates: false` | | no, decided from the config files |
| 21.2.6 | 21.2.6 | `strictTemplates: false` | `--forceStrictTemplates` | yes |
| 21.2.6 | 22.3.2 | `fullTemplateTypeCheck: true` | | no, decided after the open |
| 21.2.6 | 22.3.2 | `strictTemplates: true` | | yes |

"From a package" means that the application's config extends a config in `node_modules`, which holds the options.

### Each part falls back to the behavior without it

- The wrapper installs itself only for a language service from 15 to 22, and only when `openClientFile` declares four parameters. It then tells the relay over the IPC channel of the child process. Without that message the relay holds no component.
- The wrapper passes a folder only for a template whose component is open. A template with no `.ts` file of the same name opens as before.
- When tsserver returns a config from above the folder, this TypeScript no longer stops there. The wrapper removes itself, and the relay holds no further component.
- With `--tsdk` in `ngserver_arguments`, `ngserver` may load another TypeScript than the launcher found, so the launcher adds neither part.

### Zed sees a component only while Zed has it open

`ngserver` computes diagnostics for the files that are open in it ([`session.ts` L427-L443](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/session.ts#L427-L443)), and it publishes nothing when a file closes ([`session.ts` L678-L687](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/session.ts#L678-L687)). A held component is open in `ngserver`, so `ngserver` publishes diagnostics for it. The relay keeps them back while Zed does not have the component open. It compares file paths, because `ngserver` writes a URI differently from Zed. A path with `@` in it is one example.

When you open the component in Zed, `ngserver` gets Zed's text and its diagnostics pass through. When you close it while its template is still open, the relay sends `ngserver` the text on disk in place of the `didClose`, and it keeps the diagnostics back again. Zed then holds the last diagnostics that `ngserver` published, the same as without the relay. When the template closes, the relay sends the `didClose` of the template first and the `didClose` of the component second.

### What the scope changes in a generated workspace

A generated workspace has two applications of 450 components each, two libraries, and 1,200 other TypeScript files under a root config with no `include`. Each application and one library have their own solution-style `tsconfig.json`. The second library has only the root config. tsserver reported these program sizes after the first template opened, in one run for each cell.

| Template opened first | Files in its program, setting off | Files in its program, setting on |
|---|---|---|
| Application | 5,807 | 3,252 |
| Library with its own config | 5,807 | 1,348 |
| Library under the root config only | 5,807 | 5,807 |

The setting has three costs. A session with templates of two applications holds one program for each, where the root program held both. A template with no `.ts` file of the same name still loads the root program, next to the application's program when other templates are open. When the config files do not settle that a folder loses the scope, the first template of the folder that loses it loads the project of its component once before it loads the root program.

The launcher decides when a template opens. After you change `strictTemplates` or `fullTemplateTypeCheck` in a config, restart the language server.

### What the scope changes in two Nx workspaces

A test client opened a 40 KB template in two Nx workspaces. It then changed one line five times and asked for a completion list five times. Each side ran three times, and the two sides alternated run by run. The table gives the instructions that the `ngserver` process retired, in billions. macOS counts them for each process, and other work on the machine changes the count little. Each number for the open is the median of 3 runs. Each number for an edit or a completion is the median of 15 operations. The last column is the memory footprint of the process when the first diagnostics arrived.

| Workspace | Setting | Files in the program | Open until the first diagnostics | Edit until its diagnostics | Edit and completion list | Memory |
|---|---|---|---|---|---|---|
| Angular 22.2.7 | off | 8,394 | 159.2 | 7.67 | 11.95 | 1,962 MB |
| Angular 22.2.7 | on | 4,860 | 108.2 | 5.30 | 7.59 | 1,330 MB |
| Angular 21.2.6 | off | 7,618 | 138.5 | 5.45 | 9.16 | 1,682 MB |
| Angular 21.2.6 | on | 4,539 | 99.6 | 3.56 | 6.12 | 1,247 MB |

With the setting on, `ngserver` did 28% to 32% less work for the open and 31% to 36% less for an edit or a completion.

The larger difference appears when a TypeScript file of the same application is open next to the template. With the setting off, tsserver holds two programs. The root program serves the template, and the program of the application serves the TypeScript file. A change of the TypeScript file updates both. In the Angular 22.2.7 workspace the client opened such a file after the template and changed it five times, in two runs for each side. With the setting off the file took 10.9 s and 16.5 s to open, because tsserver loaded the second program. With the setting on it took 1.4 s and 1.5 s. One change of the file cost 12.2 billion instructions with the setting off and 5.1 billion with it on, as the median of 10 changes.

A template that stays on the root config costs the same with the setting on. In an application of the Angular 22.2.7 workspace that sets `"strictTemplates": false`, the open took 148.9 billion instructions with the setting off and 149.1 billion with it on.

## One language server release serves every project

The extension installs one `@angular/language-server` release, currently 22.3.2, and uses it for every project. The server comes with `@angular/language-service` and TypeScript 6.0.3 as dependencies.

The language service ships its own copy of the Angular compiler. It never loads your project's `@angular/compiler`. It reads `@angular/core` from each tsconfig's directory and turns template features on or off by that version ([`language_service.ts` L1001-L1007](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/packages/language-service/src/language_service.ts#L1001-L1007)). Control flow blocks need 17.0, `@let` needs 18.1, and default `strictTemplates` needs 22. One server can therefore serve projects on different Angular versions in one monorepo.

The VS Code extension makes the same choice. It probes only its own install directory for TypeScript and the language service ([`client.ts` L441](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/client/src/client.ts#L441), [L518](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/client/src/client.ts#L518)).

The extension differs from VS Code in one respect. It passes your project first in both probe lists, and its own work dir second. The extension uses your project's `typescript` and `@angular/language-service` when they are installed. `ngserver` accepts TypeScript 5.0 or later and language service 15.0 or later ([`version_provider.ts` L15-L16](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/version_provider.ts#L15-L16)). TypeScript 7 has no `tsserverlibrary`. In testing, `ngserver` skipped a TypeScript 7 project and loaded the bundled 6.0.3.

`ngserver` 22.3.2 gave correct answers on an Angular 21 project with its TypeScript 5.9.3. It was as fast as `ngserver` 21.2.27 and used 29 MB less memory. The [measurements](#the-chosen-design-starts-in-13-s-on-a-new-project) section has the numbers. Angular 17 to 20 projects are untested.

## Templates work in both Angular and HTML buffers

### Template files keep their names

Zed picks a file's language by the longest matching file suffix ([`available_languages.rs` L241-L330](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/language/src/available_languages.rs#L241-L330)). Suffixes take no globs. The `Angular` language claims `component.html` and `ng.html`. A bare `html` suffix would tie with the `HTML` language on every `.html` file, and registration order would pick the winner.

Since Angular CLI 20, `ng new` names templates `app.html`. Those files open as `HTML`. The extension still serves them, because `angular-language-server` also attaches to HTML buffers in Angular worktrees.

| | Angular buffer | HTML buffer |
|---|---|---|
| Files | `*.component.html`, `*.ng.html`, and files you map with `file_types` | every other `.html`, including `app.html` |
| Highlighting | tree-sitter-angular | HTML grammar |
| Angular diagnostics, completion, hover, definition | `ngserver` | `ngserver`, in Angular worktrees |
| HTML completion and CSS in `style=""` | `angular-html-language-server` | Zed's HTML extension |
| Emmet | the Emmet extension, which already lists `Angular` | the Emmet extension |
| Tailwind | needs two settings | works |
| Formatting | Prettier, once you allow it | Prettier, with the parser from your `.prettierrc` |

To get Angular highlighting in a file such as `app.html`, map it to `Angular` with Zed's `file_types` setting.

Tailwind completion in `Angular` buffers needs `-` in the language's `completion_query_characters`. Zed's HTML extension lists it. Without it, Zed ends the completion query at the dash. Typing `bg-` then opens an unfiltered list that starts with variants such as `*:` and `not-first:`. A test in Zed Preview 1.32.0 showed this with zed-angular 0.0.7, which leaves the setting out. The extension's `Angular` language config sets `completion_query_characters = ["-"]`.

### Every template reaches the server as `html`

`ngserver` loads the project of an external template only when the client sends language id `html` ([`session.ts` L630](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/session.ts#L630)). It then looks for a `.ts` file with the same base name ([`session.ts` L850-L852](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/session.ts#L850-L852)). zed-angular sends `angular`, so go-to-definition returns nothing until you open the component ([#89](https://github.com/nathansbradshaw/zed-angular/issues/89)).

The extension maps both `Angular` and `HTML` to language id `html`. A test opened only a template that shares its component's base name. `ngserver` 21 and 22 both returned diagnostics, definitions, and hovers in about 1 s. The same test with id `angular` got nothing from `ngserver` 21. `ngserver` 22 answered definition and hover but never published diagnostics.

Some templates have a base name that differs from their component, such as `profile-card.view.html` next to `profile-card.ts`. Such a template gets nothing until some `.ts` file of the same project is open. Every configuration tested has the same gap. The fix belongs in `ngserver`, which could find the component through its `templateUrl`.

### Highlighting comes from tree-sitter-angular

[tree-sitter-angular](https://github.com/dlvandenberg/tree-sitter-angular) is the only Angular grammar in use. Neovim uses it, and an open Helix pull request adds it. The extension pins a [fork](https://github.com/moddi3/tree-sitter-angular/tree/angular-zed) that adds 52 fixes to its latest commit, `38a8014`. Each fix sits on its own branch. 39 branches form three groups for expressions, blocks, and text. Each group can go upstream as one pull request, as [#102](https://github.com/dlvandenberg/tree-sitter-angular/issues/102) proposes. Eight of those branches build on another branch in the same group, and the other 31 start at `38a8014`. The last 13 branches build on all three groups, so they can go upstream only after them. The fork also updates tree-sitter-cli to 0.27.2 and merges the open upstream pull request [#98](https://github.com/dlvandenberg/tree-sitter-angular/pull/98), which parses any expression in `@switch`.

The extension needs the fork because upstream has merged nothing since May 2026. Upstream's latest commit parses 32 of the 78 valid test templates without errors, and the fork parses all 78. A wider set of 366 small templates has 281 that Angular accepts. Upstream parses 96 of those 281 without errors, and the fork parses all 281.

In expressions, the fixes cover `typeof`, `void`, `instanceof`, unary `+` and `-`, `++` and `--`, `item.path!`, `a!.b`, `f!()`, `?.[`, `?.()`, tagged templates, and numbers such as `1e3` and `.5`. Operators and pipes nest the way Angular's parser nests them. Any expression can be an operand, a call argument, an array element, or a pipe argument, including a regular expression or an arrow function. In bindings and interpolations, any part of an expression can use character references, such as `&#38;&#38;`, `=&gt;`, `t&#121;peof`, `&nbsp;` between tokens, or `&semi;` between actions. Block parameters and `@let` read references as written, as Angular does. Escapes such as `\n` in strings and template literals get their own node. `//` comments parse in bindings, interpolations, block parameters, `@let` values, and ICU switch values. A NUL or a control character up to U+0008 between expression tokens counts as a space, as in Angular. In blocks, the fixes cover `@for` with a computed `track` or `let` before `track`, `@default never`, a `@default` without a body before a `@case`, `hydrate` triggers and trigger lists in `@defer`, `@boundary`, `@content`, an empty `@switch`, and extra `;` in block parameters.

In tags and text, the fixes cover animation bindings, structural directive syntax such as `then` and keys without a colon, comments between attributes, attributes without a name, and event targets such as `(window:resize)`. `bind-`, `on-` and `bindon-` parse as bindings. A class name such as `[class.w-50%]` and a binding name with a colon such as `[attr.xml:lang]` each stay one name. Plain attribute values such as `title="Hi {{ name }}"` contain interpolations. The fixes also parse binding values in single quotes or without quotes, ICU messages with empty cases or any type such as `selectordinal`, and a lone `&`, `<` or `@` in text ([#55](https://github.com/nathansbradshaw/zed-angular/issues/55)). A `{{` without a closing `}}` stays text, as in Angular. Its text ends at the end of its line, where Angular reads on to the next tag. Each part of a long binding name such as `(keydown.control.enter)` is its own node, so every part gets the same color. Processing instructions such as `<?xml ?>` and CDATA sections parse.

Elements nest as Angular nests them. A void element such as `<br>` holds no content. A start tag closes the open element that Angular's `closedByChildren` table names, as in `<option>a<option>b`. A block's `}` closes the elements left open inside the block. An end tag closes the element with the same namespace and local name, and `</ div>` closes a `div`. A `<style>` in svg or math holds interpolations, and `<svg:script>` holds raw text.

The pinned commit sits 56 commits after that branch. Those commits hold 36 more fixes and rebuild the grammar for size. One set of expression rules serves every context, and the scanner reads the tokens that depend on context. The parser has 1,343 states, and its WASM build is 231,980 bytes. Before, the parser had 4,015 states and a build of 1,605,256 bytes. The fork's CI fails when the parser or the build exceeds a limit.

The fork keeps 40,280 test templates, each with the tree that the grammar gives it and the verdict of Angular's compiler. It also keeps 4,395 edits. Each edit must parse incrementally to the same tree as a fresh parse. The query tests of the extension read the same templates.

A template that is broken while you type keeps its structure in six cases. A block parameter without its `)` keeps its block. A unary operator before `**` is an error of one token. A block's `}` closes an element that is still open and marks the element with an `erroneous_end_tag`. An interpolation with an unfinished expression, such as `{{ }}` or `{{ a. }}`, is a local error. An interpolation that no `}}` ends leaves the lines below it as blocks and elements. A keyword at the start of an expression, such as `in` on the way to `input`, is an error of that word alone.

The fifth case differs from Angular on purpose. Angular reads the lines up to the next tag as text. The fork's check inserts an unfinished interpolation before each line of the `ng new` template and fails when one error covers more than half of the template. It also types each keyword at the start of every expression of that template and fails when the tree outside the expression changes.

The fork still differs from Angular in a few ways. Angular rejects 1,560 of the test templates that the grammar parses without an error, such as `[x]="a = b"` and `(click)="a | p"`. Angular's language server reports both in Zed, so the errors still show. Angular accepts 111 templates that give error nodes. Examples are a control character before the `)` of a block parameter and an incomplete expression inside an `ngNonBindable` element. A few others parse with a tree unlike Angular's. A text node never holds only whitespace, while Angular keeps the spaces in `<textarea> & </textarea>` as separate pieces. The scanner can save only 1024 bytes of state, so in 85 nested custom tags whose 10-character names all differ, an end tag becomes an `erroneous_end_tag`. The fork's [`known-differences.md`](https://github.com/moddi3/tree-sitter-angular/blob/7373283561a0322f3b57dbcec5068ad2a878eb94/test/fixtures/known-differences.md) lists every template with a different verdict.

Upstream's query files use Neovim-only features, so the extension writes its own queries for Zed's capture names. zed-angular's queries color every dashed tag as a type ([#76](https://github.com/nathansbradshaw/zed-angular/issues/76)) and color `*` in `a * b` as a binding. The new queries come with query tests.

Zed colors each position with the last capture that covers it ([`buffer.rs` L5782-L5830](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/language/src/buffer.rs#L5782-L5830)). A later pattern therefore beats an earlier one on the same node, and a child beats its parent. The query test applies the same rule to the captures from the tree-sitter CLI and checks the color of chosen spots in the test templates.

`ngserver` provides no semantic tokens ([`initialization.ts` L19-L63](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/handlers/initialization.ts#L19-L63)). All template highlighting comes from the grammar.

### Inline templates get Angular features without HTML completion

Zed's TypeScript grammar already injects the language named `Angular` into `@Component({ template })` and CSS into `styles` ([`injections.scm` L113-L162](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/grammars/src/typescript/injections.scm#L113-L162)). Naming the language `Angular` is all the extension does for inline highlighting.

`angular-language-server` attaches to TypeScript buffers. It gives Angular diagnostics, completion, hover, and definition inside inline templates. It also answers CSS completion and hover inside `styles`. Angular's hover returns nothing outside templates and decorator fields ([`language_service.ts` L319-L330](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/packages/language-service/src/language_service.ts#L319-L330)). It therefore does not repeat vtsls's hover in plain TypeScript code ([#26](https://github.com/nathansbradshaw/zed-angular/issues/26)). In Zed Preview 1.32.0, hover and completion in `app.ts` each showed one result.

Tailwind completes classes in inline templates with no settings. It already runs for TypeScript buffers, and the `Angular` config opts it into string scopes. Without that opt-in, Zed sent Tailwind no completion request inside the template.

Plain text in an inline template shows TypeScript's string color. TypeScript's grammar colors the whole template literal, and the Angular grammar has no capture for text that would cover it.

Inline templates get no HTML completion or Emmet. Zed starts no language server for an injected region. The pull request that added it ([zed#46870](https://github.com/zed-industries/zed/pull/46870)) closed without merging.

## Existing extensions handle stylesheets

Zed has CSS built in. The `scss` extension covers SCSS and indented Sass, and the `less` extension covers Less. Their grammars parse `:host`, `:host-context()`, and `::ng-deep` with no errors. So does the CSS grammar version that Neovim pins. The extension does not depend on the two third-party extensions. Install them if your project uses those languages.

## Prettier formats templates by default, and oxfmt is opt-in

### Prettier follows what `ng new` sets up

`ng new` 22.3 sets up Prettier in every new project. It lists `prettier` in `devDependencies` and writes a `.prettierrc` that formats `*.html` with the `angular` parser ([`.prettierrc.template`](https://github.com/angular/angular-cli/blob/v22.3.0/packages/schematics/angular/workspace/files/.prettierrc.template)). The extension follows that choice and leaves formatting to Zed's built-in Prettier.

Zed's Prettier already does what a Prettier server in the extension would do. It finds the project's own Prettier in `node_modules` ([`prettier.rs` L79-L112](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/prettier/src/prettier.rs#L79-L112)). It reads the project's config and `.editorconfig`, and it skips files listed in `.prettierignore` ([`prettier_server.js` L175-L183](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/prettier/src/prettier_server.js#L175-L183)). It also applies your `prettier.plugins` and `prettier.options` settings. A second Prettier setup would repeat that work and ignore those settings.

With `formatter: "auto"`, Zed uses Prettier only for languages with `prettier.allowed: true` ([`lsp_store.rs` L1852-L1860](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/project/src/lsp_store.rs#L1852-L1860)). Zed's defaults set it for HTML, Vue, Svelte, and Astro. `Angular` has no entry. An extension's `config.toml` can set only four defaults for its language, such as the tab size ([`language_registry.rs` L1109-L1117](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/language/src/language_registry.rs#L1109-L1117)). `prettier.allowed` is not one of them. [zed#67867](https://github.com/zed-industries/zed/discussions/67867) asks for an `Angular` entry in Zed's defaults, or for a way for extensions to set it. [zed#67874](https://github.com/zed-industries/zed/pull/67874) adds the entry.

Until then, Prettier behaves differently in the two kinds of template buffer:

- In an HTML buffer, such as `app.html`, Zed's Prettier already runs. Zed passes no parser for `.html` files in HTML buffers ([`prettier.rs` L603-L633](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/prettier/src/prettier.rs#L603-L633)). Prettier then takes `parser: angular` from the project's `.prettierrc`. Without that override, Prettier formats the file as plain HTML.
- In an `Angular` buffer, you turn Prettier on with `prettier.allowed: true` for `Angular`. The `Angular` language sets `prettier_parser_name = "angular"`, so Zed passes the `angular` parser.

Prettier 3.10.2 changes the meaning of `(click)="--count"` ([prettier#20688](https://github.com/prettier/prettier/issues/20688)). Fixes are open in [angular-estree-parser#430](https://github.com/prettier/angular-estree-parser/pull/430) and [prettier#20689](https://github.com/prettier/prettier/pull/20689).

### oxfmt runs only when you turn it on

oxfmt 0.81.0 has a native Angular formatter. The test corpus had 3,114 files from 48 test templates, `ng new`, and angular/components. oxfmt changed the meaning of no template. Prettier changed the meaning of three. Both tools rewrote `style` and `allow` values in the same 9 files. oxfmt matched Prettier's output byte for byte on 3,044 of 3,102 files.

oxfmt picks its Angular formatter only for files named `*.component.html` ([`support.rs` L384](https://github.com/oxc-project/oxc/blob/96759423bd39a7be38d74ed3549c1b840d0199c9/apps/oxfmt/src/core/support.rs#L384)). On angular/components, the plain HTML formatter refused 14 valid templates. It also lowercased a `maxLength` attribute, which can bind a different directive input.

The extension therefore runs its own oxfmt as `angular-oxfmt`. It generates a config in its work dir that copies your project's options and adds one association, `**/*.html` to `angular-html`. It passes that file as `fmt.configPath`. The extension writes nothing to your project. Formatting one template takes under 1.3 ms at p95.

The extension declares the server with `opt_in_languages = ["Angular"]` ([`extension_manifest.rs` L261-L264](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/extension/src/extension_manifest.rs#L261-L264), Zed 1.31.0 and later). Zed starts it only when you list it in `language_servers`. Set it as the formatter too, because `"auto"` picks Prettier first once Prettier is allowed:

```json
{
	"languages": {
		"Angular": {
			"language_servers": ["angular-oxfmt", "..."],
			"formatter": { "language_server": { "name": "angular-oxfmt" } }
		}
	}
}
```

The generated config has four limits:

- Your project's `ignorePatterns` do not apply. `.prettierignore` and `.editorconfig` still do.
- Nested configs become overrides of the root config, so root options leak into nested folders.
- Relative globs inside a JavaScript or TypeScript config do not apply.
- Edits to your config apply after a server restart.

The extension returns the same `fmt.configPath` from both its initialization options and its workspace configuration. Zed sends the workspace configuration right after start, and an empty one erases the path ([`lsp_store.rs` L680-L708](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/project/src/lsp_store.rs#L680-L708)). [oxc#30810](https://github.com/oxc-project/oxc/issues/30810) asks oxfmt to accept editor associations without replacing the project config. That change would remove all four limits.

`angular-html-language-server` starts with `provideFormatter: false`, so it never competes with either formatter.

## The oxc extension handles linting

The extension adds no linter. The oxc extension already runs oxlint on `.ts` files. oxlint ran three `@angular-eslint` rules as JavaScript plugins and caught all three planted mistakes. oxlint cannot lint templates, because its plugins cannot use the Angular template parser yet. Template errors come from `ngserver`.

## Navigation runs through definitions

`ngserver` resolves definitions from a template to the component class and its members, and to pipes and directives. The language service also treats `templateUrl` and `styleUrls` strings as definitions ([`definitions.ts` L74-L82](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/packages/language-service/src/definitions.ts#L74-L82)). A test run in Zed still has to confirm these definitions.

Zed sends rename to the first capable server in your `language_servers` order ([`project.rs` L4874-L4919](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/project/src/project.rs#L4874-L4919)). If vtsls comes first, a rename in a `.ts` file skips templates ([#19](https://github.com/nathansbradshaw/zed-angular/issues/19)). `ngserver` uses Angular's rename, which also covers templates. It turns rename off in projects that do not use strict templates. An extension cannot set the default order.

Zed gives extensions no commands and no way to send custom LSP requests ([zed#18043](https://github.com/zed-industries/zed/issues/18043)). `ngserver` serves "go to component", "go to template", and "view type-check block" only as custom requests. The launcher already relays every message, so a later version could offer these as code actions. Each action would run through `workspace/executeCommand` and open the file with `window/showDocument`. Both are standard requests that Zed supports. The same relay could turn `angular/projectLoadingStart` into a `$/progress` indicator ([#2](https://github.com/nathansbradshaw/zed-angular/issues/2)).

## Why Angular does not run inside vtsls

Vue, Svelte, and Astro load a TypeScript plugin into vtsls. Angular's language service can run the same way. A prototype of that design ran against the standalone `ngserver` design on three projects.

The plugin design did worse in four ways:

- It cannot serve a template before a `.ts` file opens. tsserver has nothing like `ngserver`'s search for the component that owns a template.
- On angular/components, opening the template first doubled tsserver's CPU time. It also added 1.3 GB of memory, compared with opening the `.ts` file first.
- It returned no template completions at all without `configNamespace: "typescript"`.
- vtsls on TypeScript 7 cannot load the Angular plugin, because TypeScript 7 has no plugin API.

Its one advantage is memory when a `.ts` file opens first. It then saves 160 to 310 MB, the cost of the second TypeScript program in the standalone design. That saving does not justify a fork of vtsls or `@angular/language-service`.

## The chosen design starts in 1.3 s on a new project

All numbers come from a benchmark client kept outside this repo. The client sends Zed's initialization options and language ids. It does not run Zed itself.

- Machine: Apple M1, 8 cores, 16 GB, macOS, Node 26.14.0. Desktop apps kept the load average between 1.7 and 4.2, so the client alternated the two designs run by run.
- Servers: `@angular/language-server` 22.3.2 and 21.2.27, `@vtsls/language-server` 0.3.0.
- Projects: `ng new` 22 on TypeScript 6.0.3, `ng new` 21 on TypeScript 5.9.3, and [angular/components](https://github.com/angular/components) at `5f192ec`.
- Checks: the client checked every completion, hover, and definition response for the right content. The 50 timed runs of the main comparison sent 18,000 requests and got 0 errors.

Results for the chosen design, with the median and the range across runs:

| Project | Runs | First template diagnostic | Memory after load | Completion p95 after an edit |
|---|---|---|---|---|
| `ng new` 22 | 10 | 1.27 s (1.24 to 1.35) | 924 MB | 14.7 ms |
| `ng new` 21 | 10 | 1.42 s (1.39 to 1.64) | 935 MB | 15.4 ms |
| `ng new` 21, `ngserver` 22.3.2 | 4 | 1.33 s (1.28 to 1.38) | 906 MB | 15.3 ms |
| angular/components | 5 | 3.76 s (3.71 to 4.10) | 1,467 MB | 146 ms |

"First template diagnostic" counts from process start until the server reports a planted error in an external template. It uses the runs that opened the template first. Those are half of each `ng new` set and 3 of the 5 angular/components runs. "Memory" is the macOS footprint of every server process together, including vtsls and its tsserver processes. `ngserver` itself took 378 MB on `ng new` 22 and 792 MB on angular/components.

In Zed Preview 1.32.0, the planted error in `app.html` of an `ng new` 22 project arrived 1.60 s after the server process started. That is the median of 10 runs, with a range of 1.45 to 2.63 s. The benchmark client measured 1.27 s on the same project with a different template. Zed's own startup does not explain the difference, because a run that opened the file 25 s after Zed started took 1.74 s.

A CPU profile of `ngserver` on angular/components shows what bounds startup. Of 8.4 s of busy time, TypeScript took 3.9 s and the Angular compiler and language service took 2.5 s. Both run on one thread. The standalone design reached the first template diagnostic sooner because vtsls builds its program on another core at the same time.

Latency after an edit grows with project size. On `ng new`, completion, hover, and definition answered in 9 to 16 ms at p50. On angular/components, they took 105 to 122 ms. Both designs run the same language service code and measured the same.

The benchmark has not covered these cases yet:

- VS Code's Angular extension on the same projects.
- Cold install time and a cold disk cache. One early run on angular/components took 32 s to the first diagnostic.
- Nx workspaces, monorepos with nested apps, and Yarn Plug'n'Play.

## Zed, Angular, and oxfmt set some limits

Each of these limits comes from outside the extension. Most rows link the source line and any filed upstream request.

| Limit | Effect | Cause | Upstream |
|---|---|---|---|
| No globs in language suffixes | `app.html` gets HTML highlighting unless you set `file_types` | [`available_languages.rs`](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/language/src/available_languages.rs#L241-L330) | none filed |
| Tailwind attaches to a fixed list of languages | Tailwind needs a setting in `Angular` buffers | [`lib.rs` L261-L282](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/languages/src/lib.rs#L261-L282) | [zed#67874](https://github.com/zed-industries/zed/pull/67874), [zed#67867](https://github.com/zed-industries/zed/discussions/67867) |
| Prettier needs `prettier.allowed` | Prettier needs a setting in `Angular` buffers | [`lsp_store.rs` L1852-L1860](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/project/src/lsp_store.rs#L1852-L1860) | [zed#67874](https://github.com/zed-industries/zed/pull/67874), [zed#67867](https://github.com/zed-industries/zed/discussions/67867) |
| No language server in injected regions | no HTML or Emmet completion in inline templates | [zed#46870](https://github.com/zed-industries/zed/pull/46870) closed | none open |
| Inline styles are always CSS | SCSS in `styles` highlights as CSS | [`injections.scm` L162](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/grammars/src/typescript/injections.scm#L162) | [zed#8795](https://github.com/zed-industries/zed/issues/8795) |
| No extension commands or custom requests | no "go to component", "go to template", or progress for project loading | [`lsp.rs` L569-L577](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/lsp/src/lsp.rs#L569-L577) | [zed#18043](https://github.com/zed-industries/zed/issues/18043) |
| Rename goes to one server | a rename can skip templates, depending on your server order | [`project.rs` L4874-L4919](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/project/src/project.rs#L4874-L4919) | [zed#67867](https://github.com/zed-industries/zed/discussions/67867) |
| Template lookup needs a same-named `.ts` | a differently named template waits for a `.ts` file to open | [`session.ts` L850-L852](https://github.com/angular/angular/blob/133d1f35856cc55e8236a6af0dfea49f39d0238f/vscode-ng-language-service/server/src/session.ts#L850-L852) | not filed yet |
| Two TypeScript programs per project | `ngserver` adds about 380 MB on `ng new` | `ngserver` builds its own program | none |
| TypeScript 7 has no JavaScript API | projects on TypeScript 7 get the bundled 6.0.3 | Angular 22 requires TypeScript `>=6.0 <6.1` | Angular's TypeScript 7 work is a closed prototype |
| oxfmt routes by file name | `angular-oxfmt` needs a generated config | [`support.rs` L384](https://github.com/oxc-project/oxc/blob/96759423bd39a7be38d74ed3549c1b840d0199c9/apps/oxfmt/src/core/support.rs#L384) | [oxc#30810](https://github.com/oxc-project/oxc/issues/30810) |
| Servers wait for worktree trust | each new project needs one trust click | [`lsp_store.rs` L525-L545](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/project/src/lsp_store.rs#L525-L545) | by design |

## What changes from zed-angular

zed-angular got several parts right, and the extension keeps them:

- tree-sitter-angular as the template grammar.
- `ngserver` started with `--stdio` and comma-joined probe lists.
- The `max_ts_server_memory` setting, passed to Node as `--max-old-space-size` ([#64](https://github.com/nathansbradshaw/zed-angular/issues/64)).
- Completion labels colored by kind, and indent rules for control flow blocks.
- Ideas from its forks and pull requests. These include an HTML server for the `Angular` language, an install that checks the installed version first, and a Tailwind opt-in for string scopes.

The rest changes:

| zed-angular 0.0.7 | Issues | This design |
|---|---|---|
| Runs the server from the project's `node_modules`, where `ng new` never installs it | [#97](https://github.com/nathansbradshaw/zed-angular/issues/97), [#98](https://github.com/nathansbradshaw/zed-angular/issues/98), [#99](https://github.com/nathansbradshaw/zed-angular/issues/99) | installs the server into the extension's work dir |
| Older releases pinned a server without telling it the project's Angular version | [#22](https://github.com/nathansbradshaw/zed-angular/issues/22), [#43](https://github.com/nathansbradshaw/zed-angular/issues/43), [#61](https://github.com/nathansbradshaw/zed-angular/issues/61) | latest server, version checks for each project, and `--angularCoreVersion` |
| Prints a Node stack trace when setup fails | [#14](https://github.com/nathansbradshaw/zed-angular/issues/14), [#92](https://github.com/nathansbradshaw/zed-angular/issues/92), [#99](https://github.com/nathansbradshaw/zed-angular/issues/99) | the launcher shows one message |
| Sends language id `angular` for templates | [#89](https://github.com/nathansbradshaw/zed-angular/issues/89) | sends `html` |
| Matches only `component.html` and `ng.html` | [#77](https://github.com/nathansbradshaw/zed-angular/issues/77), [#86](https://github.com/nathansbradshaw/zed-angular/issues/86) | also serves templates opened as `HTML` |
| Loses HTML completion and Emmet in templates | [#33](https://github.com/nathansbradshaw/zed-angular/issues/33), [#73](https://github.com/nathansbradshaw/zed-angular/issues/73) | runs its own HTML server for `Angular` |
| Opts Tailwind out of every template scope | [#32](https://github.com/nathansbradshaw/zed-angular/issues/32), [#87](https://github.com/nathansbradshaw/zed-angular/issues/87) | opts Tailwind into string scopes |
| Registers the server for every TypeScript and HTML buffer | [#10](https://github.com/nathansbradshaw/zed-angular/issues/10), [#26](https://github.com/nathansbradshaw/zed-angular/issues/26) | starts it only in Angular worktrees |
| Ignores renamed settings keys without a warning | [#69](https://github.com/nathansbradshaw/zed-angular/issues/69) | warns about unknown keys |
| CI checks only formatting and the build | [#47](https://github.com/nathansbradshaw/zed-angular/issues/47), [#95](https://github.com/nathansbradshaw/zed-angular/issues/95) | query tests, an LSP test client, and a test run in Zed |

## Every building block has a decision

Each row gives the decision and its evidence.

| Building block | Decision | Evidence |
|---|---|---|
| `zed_extension_api` 0.7.0 | adopt | Stable and Preview accept 0.7.0 at most ([`wit.rs` L60-L70](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/extension_host/src/wasm_host/wit.rs#L60-L70)) |
| `ngserver` from `@angular/language-server` | adopt | the only server for external templates, and the one VS Code runs |
| One latest server for every project | adopt | the language service checks the Angular version of each project. Measured on Angular 21 and 22 |
| Server and TypeScript 6.0.3 in the work dir | adopt | `npm_install_package` installs only into the work dir ([`since_v0_8_0.rs` L783-L840](https://github.com/zed-industries/zed/blob/bbe809954bc3af6cd90af1c115025d1d57c03568/crates/extension_host/src/wasm_host/wit/since_v0_8_0.rs#L783-L840)) |
| Project first, work dir second in probe lists | adopt | starts with TypeScript 7 projects in testing |
| Node launcher for version detection and errors | adopt | the WASM side cannot rely on `node_modules`. Reading the version files took 0.1 to 0.26 ms |
| Language id `html` for every template | adopt | the #89 tests above |
| `ngserver` 21 as a fallback server | defer | `ngserver` 22 served an Angular 21 project correctly in 4 runs |
| Angular plugin inside vtsls | reject | cannot serve a template before a `.ts` file opens. Uses up to 1.0 GB more than the chosen design |
| `ngserver` as a child process behind a relay | adopt | the relay answers while `ngserver` computes. It costs one Node process of 53 to 57 MB |
| One completion list for each typed word | adopt | the reused list equals a fresh list in 10,169 of 10,222 checked steps |
| Node compile cache for `ngserver` | adopt | `initialize` answered in 211 ms with a warm cache and in 363 ms without |
| Config search for a template stops at its project folder, and the relay keeps its component open | opt-in setting | an application template is served from a program of 3,252 files, down from 5,807. In two Nx workspaces `ngserver` did 28% to 32% less work to open a template. An application that turns template checks off would lose hover inside blocks, so the launcher keeps its templates on the root config |
| `--useClientSideFileWatcher` | reject | on macOS it saved 1.2% to 1.5% of the work to open a template in two Nx workspaces. `ngserver` would then miss any change on disk that Zed does not report |
| `--includeCompletionsForModuleExports false` by default | reject | it cut a completion from 1,649 ms to 1,071 ms, and it removes the quick fix that imports a component. The `ngserver_arguments` setting passes the flags |
| Custom requests as code actions | defer | the relay does not offer them yet |
| `--disableBlockSyntax` | reject | `ngserver` parses the flag and never uses it |
| tree-sitter-angular, forked at `38a8014` | adopt | the fork parses all 78 valid test templates, and upstream parses 32. Upstream has merged nothing since May 2026 |
| New highlight queries with tests | adopt | zed-angular's queries mislabel tags and operators |
| `-` in `completion_query_characters` | adopt | Zed's HTML extension lists it. Without it, typing `bg-` in a test run gave an unfiltered Tailwind list |
| Zed's built-in inline template injection | adopt | no injection work needed |
| Claiming all `.html` files | reject | takes over plain HTML projects |
| Own copy of `vscode-html-language-server` for `Angular` | adopt | extension servers cannot attach to another extension's language from settings |
| CSS, SCSS, Sass, and Less from existing extensions | adopt | 0 parse errors on Angular selectors |
| Zed's built-in Prettier as the default | adopt | `ng new` sets up Prettier, and Zed's Prettier uses the project's install and config. `Angular` buffers need a Zed default or your setting. Bug [prettier#20688](https://github.com/prettier/prettier/issues/20688) is open |
| A Prettier server in the extension | reject | repeats Zed's Prettier and ignores your `prettier` settings |
| `angular-oxfmt` | adopt, opt-in | changed the meaning of no template in 3,114 files. Waits for oxfmt fixes after 0.81.0 to ship |
| oxlint for templates | reject | its plugins cannot use the Angular template parser |
| Own Angular parser or language server in Rust | reject | the gaps are grammar rules. Template semantics stay in the Angular language service |
| Biome or Volar for Angular templates | reject | Biome has no Angular support in a release. The Volar Angular project stopped in 2023 |
| TypeScript 7 as the server's TypeScript | reject for now | it has no `tsserverlibrary`, and Angular 22 requires TypeScript `>=6.0 <6.1` |

## A test run in Zed must answer these questions

The benchmark client has not run Zed itself. A scripted test run in Zed has to answer these questions:

- Do `ngserver` and an HTML server list the same HTML elements twice in a template? Setting `html.suggest.html5: false` on `angular-html-language-server` could remove the copies.
- Does vtsls or `ngserver` come first for rename by default?
- Which `file_types` globs does Zed accept for templates such as `src/app/**/*.html`?
- Does Zed's Prettier format `app.html` with the `angular` parser from the project's `.prettierrc`?
- Does `angular-oxfmt` format templates on save when you set it as the `formatter`?
- Does the `ngserver` child process stay hidden on Windows? The launcher sets `windowsHide`, and no test has run on Windows.
- Does a system Node older than 22.22.3, which Zed accepts, start `ngserver` 22? The server's `engines` field excludes it.
