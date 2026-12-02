# 0019 — TypeScript on Node.js, in one repository and one package

**Status:** Accepted · **Date:** 2026-11-29 · **Supersedes:** [0004](0004-language-runtime-and-repository.md) · **Serves:** `NFR-01`, `NFR-10`, `INT-08`, `INT-12`

## Context

[0004](0004-language-runtime-and-repository.md) chose TypeScript on Node.js, in one repository split into pnpm workspaces. Its context and its reasons for TypeScript, Node.js and one repository still hold and are not repeated here.

Setting up the repository on 2026-11-29 showed that workspaces cannot be installed where the maintainer's working copy lives, an SMB share on a NAS running Samba:

- **pnpm workspaces need links.** Each workspace package is linked into `node_modules`, and pnpm's default layout links every dependency.
- **Windows cannot create links on that share.** Junctions only exist on local NTFS volumes. Samba refuses symbolic links created by Windows clients, and has no setting to allow them. Tested on the share with Developer Mode on and remote-to-remote link evaluation enabled: every link type failed with `EPERM`, while the same test passed on a local disk.
- **Copies are not a substitute.** A copied workspace package goes stale when its source changes, and Node refuses to strip types from files under `node_modules`, which breaks running development code directly.

Two further problems on the share were found and worked around while testing:

- **Staged file renames.** pnpm's default import (hard links from its store, staged and renamed into place) fails with `Access is denied` on the share. Copying files works.
- **`pnpm run`.** pnpm resolves the mapped drive to its `\\?\UNC\…` path and puts that on the `PATH` it gives scripts; the generated command shims then hand Node a path it cannot resolve. `node --run`, Node's own script runner, keeps the drive letter and works.

## Decision

**All application code is TypeScript, run on Node.js, in one repository that is a single package.** Everything in 0004 stands except how the repository is divided:

- **One language, Node.js on its Active LTS line, portable code, schema validation at every boundary, and no other language in the application:** unchanged from 0004.
- **One package.** The repository has one `package.json`. Its directories keep 0004's layout and roles: `packages/record`, `packages/inference`, `packages/pipeline`, `packages/templates`, `apps/server`, `apps/worker` and `eval/`.
- **Package-style imports through Node subpath imports.** Code imports a library directory by name, as `#record`, `#inference`, `#pipeline` or `#templates`, never by a relative path into another directory. Each name maps to its source under the `development` condition and to compiled output otherwise. Node, TypeScript and Vitest all resolve these without links.
- **Tooling:**
  - **pnpm** for dependencies, with the flat (`hoisted`) layout and copied files, so an install creates no links.
  - **`node --run`** to run the package scripts (`typecheck`, `test`, `build`), locally and in CI.
  - **The TypeScript compiler** with strict settings and erasable syntax only, as in 0004. One configuration checks the whole repository and one builds it to `dist/`.
  - **Vitest** for tests, as in 0004.

## Consequences

- The working copy can live on the share, and nothing in the toolchain depends on links.
- **Dependencies are declared once, for the whole repository.** Nothing stops `record` from importing a library only `pipeline` should use, or one library directory from importing another it should not. If that becomes a problem, a lint rule restricting imports per directory can enforce the boundaries that separate `package.json` files gave.
- **Phantom dependencies are possible.** The flat layout lets code import a package that is only a dependency of a dependency. Typechecking catches most of these, because TypeScript only sees types for what is installed.
- **Installs copy every file**, which is slower than linking, and running tests or the compiler over SMB reads many small files over the network. Watch mode is less reliable on a network drive.
- **`pnpm run` does not work on the share.** Contributors use `node --run`, which works everywhere.
- Splitting into workspaces later stays a contained change: the directory layout and the `#` names are already the package boundaries.

## Alternatives considered

- **Keep workspaces and move the working copy to a local disk.** Keeps 0004 unchanged and costs about 1 MB of disk, with the share kept as a backup clone. Declined by the maintainer, who wants the share to stay the working copy.
- **Develop inside WSL with the share mounted over NFS.** Linux can create links over NFS. Rejected: it moves the whole toolchain into Linux, and Windows 11 Home has no NFS client for the editor side.
- **Copied (injected) workspace packages.** Rejected: copies go stale, and Node will not run TypeScript from under `node_modules`.
- **Relative imports across directories.** Works without links, but loses the named boundaries and makes moving a library directory a repository-wide edit.
