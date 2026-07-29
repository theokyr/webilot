# Visual Studio extension POC research

Accessed 2026-07-17.

## Corpus ledger

| Source | Revision / license | Coverage | Inspected material | Finding |
| --- | --- | --- | --- | --- |
| This repository | Local worktree before this change / MIT | Architecture and integration seam | `README.md`, `package.json`, `packages/infra/src/webilot.ts`, `packages/cli/src/bin.ts`, `docs/ARCHITECTURE.md` | The CLI and `createWebilot` facade already preserve the full application workflow. A launcher can integrate without recreating policy. |
| Microsoft VSExtensibility | `2f74457eb241552cd725c8ca544fd99797ef546e` / MIT | Representative official samples | Root `README.md` and `LICENSE`; `SimpleRemoteCommandSample`; `VSProjectQueryAPISample/ShowActiveProjectCommand.cs` | The current out-of-process SDK supports Tools-menu commands and active-project path queries on Visual Studio 2022 17.14+. |
| Microsoft Learn, VisualStudio.Extensibility | Unversioned web documentation | Documentation only | Extensibility-model comparison, getting started, debugging, and .NET compatibility pages | Microsoft recommends the new model where its API coverage is sufficient; it uses a separate extension host and current supported .NET LTS runtimes. |

No source bodies or assets were copied. The POC generalizes the documented command, project-query, and extension-metadata patterns with Webilot-specific behavior.

## Decision

Use a single out-of-process command that launches the existing terminal harness at the active project's Git root. This is smaller and safer than a remote-UI tool window for the first proof: all transport, persistence, binding, validation, and patch activation continue through the existing TypeScript application.

## Rejected for this slice

- A C# reimplementation of the protocol or patch policy would create two authorities and risk schema drift.
- Automatically applying a response from the extension would violate the explicit operator-action invariant.
- Embedding an interactive terminal in Remote UI adds substantial lifecycle and terminal-emulation work before proving the integration seam.

## Verification limits

The project is designed to build with `dotnet build` on Windows. Cross-platform compilation on the current Linux host is attempted as a structural check, but installing and exercising the VSIX requires Visual Studio on Windows.
