# Portside

Portside is a macOS desktop client for private Git workspaces on the LAN host. The registered project list comes from Studio over SSH. Selecting a project shows its Git branch and checkout status, media count, local inbox, and development URL. Imports use the existing verified LAN importer.

The DeepSeek panel uses the installed DeepSeek Harness through ACP. Each project opens its own session context with its LAN checkout, Git origin, and media path. Prompts can use those paths to manage the selected project's remote workspace over SSH. Tool permission requests from DSH open a native dialog. The app turns off DeepSeek Harness session-log and telemetry uploads for these sessions. The configured model still receives the prompt and the tool context needed to answer it.

## Using the app

On an Apple Silicon Mac, open the disk image from [Releases](https://github.com/iamtouchskyer/portside/releases/latest) and drag Portside into Applications. In **连接设置**, enter your SSH target, the absolute path to the project registry on the host, and optionally the path to your `dsh` executable. Portside reads an existing `~/.config/portside/config.toml` when present. On first launch, settings from the earlier LAN Projects installation are copied into the Portside data folder.

On another Mac, authorize that machine's SSH key on the LAN host and verify the host key. Install or sign in to DeepSeek Harness on that machine. The App finds `~/bin/dsh`, `~/.local/bin/dsh`, or a supported system location. An executable elsewhere can be selected by absolute path in Connection Settings. Material imports use Python 3.11 or later. A reclaim-enabled inbox uses `lsof` to check for active writers. The inbox installer verifies its runtime files, launch agent, configuration, and service state before reporting success. Existing `lan-project` agents are migrated by the same install path. Studio stores the private Git origin and shared materials.

Import a local folder from the sidebar, or register an existing workspace in the host registry. Each project can use its own local inbox. The app displays active DeepSeek sessions while the window is running. Existing DSH session records use DSH's own persistence.

The app opens on the project management view with DeepSeek collapsed. The Studio checkout and other Git worktrees, code sync, and media inbox are visible there. **复制项目上下文** copies the selected project's SSH target, remote paths and a read-only Git status command for use in another agent. **DeepSeek 对话** fills the main workspace and keeps the project sidebar available. **返回项目管理** or Escape returns to the management view with the current draft and messages preserved.

Each DeepSeek turn shows its current phase and keeps tool activity in one expandable summary. Reply text appears as the harness sends it. Completed replies use Markdown formatting. Scrolling up pauses automatic scrolling, and **回到最新** (**Jump to latest**) returns to the current reply.

Open **外观与语言** (**Appearance & language**) in the sidebar for the app language and theme. Choose Simplified Chinese or English, and switch between Light, Dark, Botanical Garden, Golden Hour, Ocean Depths, and Midnight Galaxy. Choices take effect immediately and are saved on this Mac, including when Studio is offline.

Portside imports the connection settings, appearance, and checkout links from the earlier LAN Projects installation. Its short opening animation follows the active theme and respects the macOS Reduce Motion setting.

## Prepare a LAN host

The host needs SSH, Git 2.38 or newer, and Python 3.9 or newer. Replace `user@studio.local` with an SSH target you already trust.

```sh
ssh user@studio.local 'umask 077; root="$HOME/Sites/Portside"; mkdir -p "$root/repos" "$root/scripts"; test -f "$root/registry.toml" || printf "[projects]\n" > "$root/registry.toml"'
scp server/project_share.py server/receive.py vendor/portside/scripts/portside_files.py user@studio.local:Sites/Portside/scripts/
ssh user@studio.local 'printf "%s\n" "$HOME/Sites/Portside/registry.toml"'
```

Use the printed path in Connection Settings. The helpers maintain the private registry and Git repositories and receive verified media uploads. Register the URL of a service you run on the host to make it accessible from a project's **访问入口**.

## Build and verification

```bash
npm ci
npm run image
```

The disk image is written to `dist/`. Use `npm run package` to build the app bundle alone. The scripts use an ad-hoc signature by default. To sign and notarize a distribution build, set `PORTSIDE_SIGN_IDENTITY` to a Developer ID Application identity and `PORTSIDE_NOTARY_PROFILE` to a configured notarytool keychain profile.

Run the fast source check, then the clean-profile checks and the live check with an authorized LAN profile that already has a registered project:

```bash
npm run check
npm run test:setup
npm run test:fresh
npm run test:startup
npm run test:appearance
npm run test:chat
npm run test:live
```

The live check uses an isolated app preferences directory and reads your configured registry. With `PORTSIDE_TEST_HARNESS=1`, it also sends a short test prompt through the configured DeepSeek Harness.

## Local inbox setup

The App runs the bundled client installer when a project inbox is enabled. The same installer can be checked or repaired directly:

```bash
python3 vendor/portside/scripts/setup_client.py doctor --project PROJECT_ID
python3 vendor/portside/scripts/setup_client.py repair --project PROJECT_ID
```

`doctor` checks the configuration, runtime file hashes, launch agent, and service state without changing files. `repair` installs missing or stale runtime files and replaces the legacy `lan-project` agent. The legacy no-subcommand form remains available for compatibility.

## Sharing and syncing projects

The project list rechecks Studio's private registry every 20 seconds while the app is open. The sidebar reports the configured host, available disk space, and one-minute load.

Choose **导入本机文件夹**, select a directory, confirm its display name and project ID, and choose **导入到 Studio**. Studio creates a private Git origin, a development checkout, and a registry entry. Portside also creates a local checkout for the importing Mac. Another authorized machine can see the project and choose **同步到本机**.

A folder that is already a Git repository must be clean, or you must explicitly confirm **只导入已提交版本** (**Import only committed work**). That choice uploads the current commit while leaving uncommitted files on the Mac.

In **连接设置**, set **本机工作副本目录** to choose where every sync picker opens. Leave it blank to use `~/Portside`. Code checkouts live in `~/Portside/<project-id>` and each project inbox lives beside them in `~/Portside/.inbox/<project-id>`. Choosing another folder in a sync picker applies to that operation. The app creates a subfolder named after the project ID or links an existing checkout in that location when its `origin` matches. The media inbox is reserved for incoming materials.

- A directory with existing Git commits shares the current branch and keeps its original local working copy linked for sync. Commit local changes first to include them.
- An ordinary folder or a repository with no commits is staged as an initial Git snapshot. The selected folder stays in place. Git ignore rules apply, with defaults for `.DS_Store`, `node_modules`, `.venv`, `__pycache__`, and `.env` files. Environment template files remain eligible. Git tracks files, so empty directories are omitted. Select each repository separately when a folder contains independent Git projects.

Use **推送提交** to send commits to Studio, and **拉取** to update a local copy with a fast-forward. A dirty checkout or divergent branch is reported without discarding changes. **更新 Studio 工作区** fast-forwards the separate remote checkout when it is on the registered branch and clean. Course files continue to use their existing Studio media and import receipts.

**访问入口** shows the development preview, the named deployment link, and the development entry point. Open or copy either address. Enter them when importing or use **编辑链接** on an existing project. Studio stores the links alongside the project so other clients see the changes. A URL may point to a live checkout or to a separate release. The Git status and latest commit date describe the listed Studio checkout.

Project sharing uses the private helper `server/project_share.py` at `scripts/project_share.py` next to Studio's registry. It stages the Git upload and working tree, then checks the registry revision before installing the completed project.

## Visual design

The light desktop layout follows OPC Design Intelligence's Modern Minimalist theme. A neutral compact sidebar and clear indigo selection keep server, project, and sync states visible. The preview has three regions for navigation, project operations, and conversations. The 3D app icon represents a Studio host connected to two computers. An editable Blender scene and its render live under `design/`.
