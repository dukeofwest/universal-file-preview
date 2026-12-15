# Release and publishing

This document records the release procedure. Each release must be validated and explicitly authorized before publication.

## Current package metadata

- Name: `@dukeofwest/universal-file-preview`
- Current version: `0.6.0`
- npm status: `0.6.0` is published publicly at [@dukeofwest/universal-file-preview](https://www.npmjs.com/package/@dukeofwest/universal-file-preview) (verified against the registry on 2026-12-06, published from `main` at commit `dfba166` and tagged `v0.6.0`). npm attached a provenance statement, recorded in the sigstore transparency log at index `4281865745`. A clean consumer project installed the published tarball and imported the package: six root exports, no runtime dependencies, the `.`, `./worker` and `./styles.css` subpaths resolved, and `createDefaultRendererRegistry()` returned no PDF renderer, as it must.
- Publishing: from 0.3.0, releases are published by the manual `Publish to npm` workflow (`.github/workflows/publish.yml`) through npm trusted publishing, without a stored npm token; npm attaches provenance. The workflow runs only from `main` (GitHub environment `npm`). Earlier versions were published locally with two-factor authentication.
- Install: `npm install @dukeofwest/universal-file-preview`
- Module format: ESM only; no CommonJS export is configured.
- License metadata: MIT, matching the existing `LICENSE` file.
- Runtime dependencies: none.
- GitHub: [dukeofwest/universal-file-preview](https://github.com/dukeofwest/universal-file-preview), primary branch `main`.

The MIT license and copyright notice were present in the project before release preparation. For future releases, verify that all included code is properly licensed and attributed.

## Before a GitHub release

1. Review all source, documentation, generated output policy, secrets, and license/attribution. Preserve the existing package lockfile.
2. Keep `.env` files, credential-bearing `.npmrc` files, tokens, private keys, local caches, and unnecessary build output out of source control.
3. Run `npm ci`, `npm test`, `npm run typecheck`, and `npm pack --dry-run`.
4. Review the exact files to commit. Do not force-push or overwrite a remote.
5. Confirm CI on `main` before tagging a release.

Verify the repository URL, pushed branch, commit, and CI result with GitHub before reporting a release.

## Before npm publication

1. Confirm that the package name is available to and controlled by the intended npm account. The 404 result is not sufficient proof of availability.
2. Verify secure npm authentication and permission without sharing a token in chat or source control.
3. Never reuse a published version. Use a patch version for compatible fixes and a minor version for compatible features.
4. Ensure the reviewed source changes are committed and the working tree is clean.
5. Run the build, tests, typecheck, and package dry run; inspect the tarball contents and secrets.
6. Install the actual tarball in a clean consumer project and verify package exports, declarations, CSS subpath, and documented examples.
7. Obtain explicit publication authorization, then start the `Publish to npm` workflow on `main` (it reruns the tests and publishes with provenance).
8. Verify the registry version and repeat the clean-consumer install using the published package. Update the changelog and installation status only after registry confirmation.

Publishing is never automatic: CI tests every push and pull request but does not publish, and the `Publish to npm` workflow runs only when started by hand. Changes to `main` require the `test` and `browser` CI checks to pass.

## Next patch release command checklist

The following is a reference checklist for a future `0.6.1` release. Review its output and obtain explicit maintainer approval before running the commit, push, tag, or publish commands.

```sh
npm version patch --no-git-tag-version
npm ci
npm run build
npm test
npm run typecheck
npm pack --dry-run
npm pack
npm install --prefix ../ufp-consumer ./dukeofwest-universal-file-preview-0.6.1.tgz
```

Initialize `../ufp-consumer` as a clean npm project before the local tarball install. In that consumer directory, verify the root ESM import, generated TypeScript declarations, and CSS subpath with the consumer's bundler. `npm pack --dry-run` alone does not verify imports.

After updating the changelog for `0.6.1` and reviewing the exact file list, the following commands show the release sequence. Inspect `git status` and `git log origin/main..HEAD` before pushing because a push of `main` sends every commit in that range.

```sh
git status --short --branch
git diff --check
git add package.json package-lock.json README.md CHANGELOG.md SECURITY.md apps/demo/server.mjs .github docs
git commit -m "chore: prepare 0.6.1 release"
git tag v0.6.1
git push origin main v0.6.1
```

Once that remote change is approved and verified, publish by starting the workflow on `main`:

```sh
gh workflow run publish.yml --ref main
```

Do not paste npm tokens into chat, files, or command history. Authenticate through npm's supported login or trusted publishing flow.

## The Visual Studio Code extension

The extension in `vscode-extension/` is versioned and released separately from the npm package; its
version (`0.1.0`) is unrelated to the library's. It vendors a built copy of the library, and which
build is recorded in the package at `media/vendor/VERSION`.

Release 0.1.0 has been prepared, reviewed and versioned, but is **not authorized or published**.
The versioning plan was approved on 2026-12-07 — the library stays at 0.6.0 and the extension is
released at 0.1.0 as it stands, so no version number moved — and the extension changelog is dated
accordingly. Approving a version is not approving a publication. What was verified, what was not,
and the versioning decision are recorded in
[the 0.1.0 release report](./release-report-vscode-0.1.0.md), along with the test, security and
dependency reports and the end-to-end checks that still need a person at a screen. That report also
records the determination that **the npm library needs no new version** for this release: `src/`,
`tests/`, `styles.css` and the lockfile are byte-identical to the published `v0.6.0`.

- Marketplace status: `0.1.0` is **published** at
  [marketplace.visualstudio.com/items?itemName=dukeofwest.universal-file-preview](https://marketplace.visualstudio.com/items?itemName=dukeofwest.universal-file-preview),
  uploaded on 2026-12-15 through the publisher page and verified against the gallery rather than
  assumed: the item page resolves, the gallery reports the version as `validated` and the extension
  as `validated, public`, and **the published package was downloaded back and is byte-for-byte
  identical to a rebuild from the working tree it was published from** — SHA-256
  `4dbd7bbe528975fe05fc31966b124add77c78bada42a276206d505654128d854`, 323,641 bytes. That rules out
  the upload or the gallery having altered the artifact.

  It does not go further than that, and the release report explains why: 0.1.0 was published from a
  tree holding `vscode-extension/README.md` as LF and `LICENSE` as CRLF, a mixture no checkout
  reproduces, because the packaged files' line endings were not pinned until afterwards. A clean
  clone rebuilds to `f50a5a33…` instead. `.gitattributes` fixes this, so **from 0.1.1 a rebuild
  from any clone will match the published package** — which is the check worth having, and the one
  to repeat on every release.

  Immediately after the upload the gallery listed the extension while the item page still returned
  404 and the version carried no `validated` flag; it became available a few minutes later. A
  record in the gallery is therefore not availability. Do not describe a future version as
  published until its item page resolves.
- Extension identifier: `dukeofwest.universal-file-preview`. The `"publisher"` field in
  `vscode-extension/package.json` must match the Marketplace publisher ID exactly, or an upload is
  rejected.
- Packaging: `npm run package:extension`, which produces a reproducible `.vsix` — fixed entry
  timestamps, so a published package can be checked against a rebuild. No packaging dependency is
  used; see [the extension document](./vscode-extension.md).
- Package contents are decided by `vscode-extension/.vscodeignore`, written as an allowlist, and
  asserted by name in `vscode-extension/tests/packaging.test.mjs`: no sources, tests, type
  declarations, source maps, `node_modules`, `docs/security` or `docs/research`.
- Publishing needs a Personal Access Token from Azure DevOps scoped to **Marketplace → Manage**.
  That token is a secret: it is never committed, never placed in the repository, and never pasted
  anywhere the packager can read it. Publishing with `vsce` would mean taking `@vscode/vsce` as a
  development dependency, which requires approval under the zero-dependency rule; uploading the
  `.vsix` through the publisher page does not.

## Versioning and release notes

Use semantic versioning: patch for compatible fixes, minor for compatible features, and major for public API breaks. Add a dated changelog entry describing user-visible changes and known limits. Tag only a validated, committed release. Do not claim a push, tag, or npm publication until the relevant service confirms it.
