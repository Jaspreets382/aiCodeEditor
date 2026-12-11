# FreeCode Studio

FreeCode Studio is a macOS desktop coding environment that combines a project
explorer, code editor, developer terminal, and a Claude Code assistant in one
application. The assistant can inspect the selected project and request
approval before making file changes or running commands.

## Features

- Open a local project and browse its files.
- Edit and save files in the Monaco-based editor, with multiple open tabs.
- Chat with Claude Code, view streamed responses, stop a response, and revisit
  saved chats.
- Let Claude inspect project files and the editor's open tabs, and open or
  close files in the editor.
- Review proposed file creation, edits, and deletions before approving them.
- Review each AI-requested command before it runs. View command output, status,
  and exit code in the AI Commands panel.
- Use the separate interactive Developer Terminal for normal shell work.
- Open HTTP and HTTPS links in assistant responses.

## Requirements

- macOS. The packaged build currently targets Apple Silicon (ARM64).
- Node.js and npm.
- Claude Code installed and available as `claude` in Terminal.
- A FreeLLMAPI unified API key for Claude Code requests.

## Run locally

```sh
git clone https://github.com/Jaspreets382/aiCodeEditor.git
cd aiCodeEditor
npm install
npm run dev
```

In the app, open a project folder and start Claude Code. The first time a
session needs the FreeLLMAPI key, the app prompts for it. The key is stored
encrypted using Electron's secure storage and is not exposed to the renderer.

## Build

Build the renderer and check TypeScript:

```sh
npm run build
```

Create a macOS ARM64 DMG:

```sh
npm run dist
```

The DMG is written to `release/`. The package build rebuilds the native
`node-pty` dependency as part of the install/build process.

## AI tool approvals and project access

Claude's file tools operate on the currently selected project. File paths are
validated by the Electron main process; file operations are restricted to the
project and reject traversal or symlink escapes. Creating, editing, or
deleting a file requires approval in the app.

AI-requested commands also require approval. The app shows the program,
arguments, working directory, and timeout before execution. Commands run
without passing the request through a shell, but they are **not** a complete
operating-system sandbox and may still access other files or the network.
Review each command carefully before approving it.

FreeCode Studio's saved chat history is separate from Claude Code's own
transcripts. Deleting a chat removes it from FreeCode Studio; it does not
delete Claude Code's transcript files.

## Project layout

```text
electron/
  main.cjs                 Electron main process and IPC
  preload.cjs              Narrow, context-isolated renderer API
  claude-session.cjs       Claude Code process and streaming session
  ide-mcp-server.cjs       Project-scoped IDE tools and approvals
src/
  App.tsx                  Main application UI
  components/              Terminal and AI command views
```

## Technology

Electron, React, TypeScript, Vite, Monaco Editor, xterm.js, and the Claude Code
CLI configured through FreeLLMAPI.
