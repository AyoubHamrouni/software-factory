> engineering-runtime can help you create engineering-runtime packages. Ask it to bundle your extensions, skills, prompt templates, or themes.

# Engineering Runtime Packages

Engineering Runtime packages bundle extensions, skills, prompt templates, and themes so you can share them through npm or git. A package can declare resources in `package.json` under the `engineering-runtime` key, or use conventional directories.

## Table of Contents

- [Install and Manage](#install-and-manage)
- [Package Sources](#package-sources)
- [Creating a Engineering Runtime Package](#creating-a-engineering-runtime-package)
- [Package Structure](#package-structure)
- [Dependencies](#dependencies)
- [Package Filtering](#package-filtering)
- [Enable and Disable Resources](#enable-and-disable-resources)
- [Scope and Deduplication](#scope-and-deduplication)

## Install and Manage

> **Security:** Engineering Runtime packages run with full system access. Extensions execute arbitrary code, and skills can instruct the model to perform any action including running executables. Review source code before installing third-party packages.

```bash
engineering-runtime install npm:@foo/bar@1.0.0
engineering-runtime install git:github.com/user/repo@v1
engineering-runtime install https://github.com/user/repo  # raw URLs work too
engineering-runtime install /absolute/path/to/package
engineering-runtime install ./relative/path/to/package

engineering-runtime remove npm:@foo/bar
engineering-runtime list                     # show installed packages from settings
engineering-runtime update                   # update engineering-runtime only
engineering-runtime update --all             # update engineering-runtime, update packages, and reconcile pinned git refs
engineering-runtime update --extensions      # update packages and reconcile pinned git refs only
engineering-runtime update --models          # refresh model catalogs only
engineering-runtime update --self            # update engineering-runtime only
engineering-runtime update --self --force    # reinstall engineering-runtime even if current
engineering-runtime update npm:@foo/bar      # update one package
engineering-runtime update --extension npm:@foo/bar
```

These commands manage engineering-runtime packages and `engineering-runtime update` can update the engineering-runtime CLI installation. For experimental installer-managed installations, `engineering-runtime update` installs the exact checked version into a staged, lockfile-backed release and activates it only after verification, leaving the current release intact if the update fails. Managed installations do not support `--force`; rerun the installer to repair one. To uninstall engineering-runtime itself, see [Quickstart](quickstart.md#uninstall).

By default, `install` and `remove` write to user settings (`~/.engineering-runtime/agent/settings.json`). Use `-l` to write to project settings (`.engineering-runtime/settings.json`) instead. Project settings can be shared with your team, and engineering-runtime installs any missing packages automatically on startup after the project is trusted.

To try a package without installing it, use `--extension` or `-e`. This installs to a temporary directory for the current run only:

```bash
engineering-runtime -e npm:@foo/bar
engineering-runtime -e git:github.com/user/repo
```

## Package Sources

Engineering Runtime accepts three source types in settings and `engineering-runtime install`.

### npm

```
npm:@scope/pkg@1.2.3
npm:pkg
```

- Versioned specs are pinned and skipped by package updates (`engineering-runtime update --extensions`, `engineering-runtime update --all`).
- User installs go under `~/.engineering-runtime/agent/npm/`.
- Project installs go under `.engineering-runtime/npm/`.
- Set `npmCommand` in `settings.json` to pin npm package lookup and install operations to a specific wrapper command such as `mise` or `asdf`.

Example:

```json
{
  "npmCommand": ["mise", "exec", "node@20", "--", "npm"]
}
```

### git

```
git:github.com/user/repo@v1
git:git@github.com:user/repo@v1
https://github.com/user/repo@v1
ssh://git@github.com/user/repo@v1
```

- Without `git:` prefix, only protocol URLs are accepted (`https://`, `http://`, `ssh://`, `git://`).
- With `git:` prefix, shorthand formats are accepted, including `github.com/user/repo` and `git@github.com:user/repo`.
- HTTPS and SSH URLs are both supported.
- SSH URLs use your configured SSH keys automatically (respects `~/.ssh/config`).
- For non-interactive runs (for example CI), you can set `GIT_TERMINAL_PROMPT=0` to disable credential prompts and set `GIT_SSH_COMMAND` (for example `ssh -o BatchMode=yes -o ConnectTimeout=5`) to fail fast.
- Refs are pinned tags or commits. `engineering-runtime update --extensions` and `engineering-runtime update --all` do not move them to newer refs, but they do reconcile an existing clone to the configured ref.
- Use `engineering-runtime install git:host/user/repo@new-ref` to update settings and move an existing package to a new pinned ref.
- Cloned to `~/.engineering-runtime/agent/git/<host>/<path>` (global) or `.engineering-runtime/git/<host>/<path>` (project).
- When reconciliation changes the checkout, engineering-runtime resets and cleans the clone, then runs `npm install` if `package.json` exists.

**SSH examples:**
```bash
# git@host:path shorthand (requires git: prefix)
engineering-runtime install git:git@github.com:user/repo

# ssh:// protocol format
engineering-runtime install ssh://git@github.com/user/repo

# With version ref
engineering-runtime install git:git@github.com:user/repo@v1.0.0
```

### Local Paths

```
/absolute/path/to/package
./relative/path/to/package
```

Local paths point to files or directories on disk and are added to settings without copying. Relative paths are resolved against the settings file they appear in. If the path is a file, it loads as a single extension. If it is a directory, engineering-runtime loads resources using package rules.

## Creating a Engineering Runtime Package

Add a `engineering-runtime` manifest to `package.json` or use conventional directories. Include the `engineering-runtime-package` keyword for discoverability.

```json
{
  "name": "my-package",
  "keywords": ["engineering-runtime-package"],
  "engineering-runtime": {
    "extensions": ["./extensions"],
    "skills": ["./skills"],
    "prompts": ["./prompts"],
    "themes": ["./themes"]
  }
}
```

Paths are relative to the package root. Arrays support glob patterns and `!exclusions`. Positive manifest globs discover visible paths in lexical order. List dot-prefixed paths directly. If a glob would need to continue through a symlink, list the symlinked resource root directly.

### Gallery Metadata

The [package gallery](https://engineering-runtime.dev/packages) displays packages tagged with `engineering-runtime-package`. Add `video` or `image` fields to show a preview:

```json
{
  "name": "my-package",
  "keywords": ["engineering-runtime-package"],
  "engineering-runtime": {
    "extensions": ["./extensions"],
    "video": "https://example.com/demo.mp4",
    "image": "https://example.com/screenshot.png"
  }
}
```

- **video**: MP4 only. On desktop, autoplays on hover. Clicking opens a fullscreen player.
- **image**: PNG, JPEG, GIF, or WebP. Displayed as a static preview.

If both are set, video takes precedence.

## Package Structure

### Convention Directories

If no `engineering-runtime` manifest is present, engineering-runtime auto-discovers resources from these directories:

- `extensions/` loads `.ts` and `.js` files
- `skills/` recursively finds `SKILL.md` folders and loads top-level `.md` files as skills
- `prompts/` loads `.md` files
- `themes/` loads `.json` files

## Dependencies

Third party runtime dependencies belong in `dependencies` in `package.json`. Dependencies that do not register extensions, skills, prompt templates, or themes also belong in `dependencies`. When engineering-runtime installs a package from npm or git, it runs `npm install`, so those dependencies are installed automatically.

Engineering Runtime bundles core packages for extensions and skills. If you import any of these, list them in `peerDependencies` with a `"*"` range and do not bundle them: `@engineering-runtime/providers`, `@engineering-runtime/runtime`, `@engineering-runtime/cli`, `@engineering-runtime/tui`, `typebox`.

Other engineering-runtime packages must be bundled in your tarball. Add them to `dependencies` and `bundledDependencies`, then reference their resources through `node_modules/` paths. Engineering Runtime loads packages with separate module roots, so separate installs do not collide or share modules.

Example:

```json
{
  "dependencies": {
    "shitty-extensions": "^1.0.1"
  },
  "bundledDependencies": ["shitty-extensions"],
  "engineering-runtime": {
    "extensions": ["extensions", "node_modules/shitty-extensions/extensions"],
    "skills": ["skills", "node_modules/shitty-extensions/skills"]
  }
}
```

## Package Filtering

Filter what a package loads using the object form in settings:

```json
{
  "packages": [
    "npm:simple-pkg",
    {
      "source": "npm:my-package",
      "extensions": ["extensions/*.ts", "!extensions/legacy.ts"],
      "skills": [],
      "prompts": ["prompts/review.md"],
      "themes": ["+themes/legacy.json"]
    }
  ]
}
```

`+path` and `-path` are exact paths relative to the package root.

- Omit a key to load all of that type.
- Use `[]` to load none of that type.
- `!pattern` excludes matches.
- `+path` force-includes an exact path.
- `-path` force-excludes an exact path.
- Filters layer on top of the manifest. They narrow down what is already allowed.

## Enable and Disable Resources

Use `engineering-runtime config` to enable or disable extensions, skills, prompt templates, and themes from installed packages and local directories. `engineering-runtime config` starts in global settings (`~/.engineering-runtime/agent/settings.json`); press Tab to switch between global and project-local modes. Use `engineering-runtime config -l` to start in project overrides (`.engineering-runtime/settings.json`) with inherited global resources dimmed.

## Scope and Deduplication

Packages can appear in both global and project settings. If the same package appears in both, the project entry wins unless the project entry has `autoload: false`, in which case it is applied as a delta over the global entry. Identity is determined by:

- npm: package name
- git: repository URL without ref
- local: resolved absolute path
