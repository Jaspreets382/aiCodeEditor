
const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell: electronShell
} = require("electron");
const ClaudeSession = require("./claude-session.cjs");
const IdeMcpServer = require("./ide-mcp-server.cjs");
const ClaudeChatStore = require("./claude-chat-store.cjs");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const pty = require("node-pty");
const pendingEditorActions = new Map();
const chatStore = new ClaudeChatStore(() =>
  path.join(app.getPath("userData"), "claude-chat-sessions.json")
);

let win;
let projectDirectory = os.homedir();
let agent = null;
let shell = null;
let claudeSession = null;
let ideMcpStartPromise = null;
const pendingFileApprovals = new Map();

function assertChatSessionRenderer(event) {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    throw new Error("Claude chat history is unavailable to this renderer.");
  }
}

function requestEditorAction(request) {
  if (!win || win.isDestroyed()) {
    return Promise.resolve({
      success: false,
      message: "Editor UI is unavailable."
    });
  }

  const requestId = crypto.randomUUID();
  return new Promise(resolve => {
    const timeout = setTimeout(() => {
      pendingEditorActions.delete(requestId);
      resolve({
        success: false,
        message: "The editor did not respond to the request."
      });
    }, 30000);

    pendingEditorActions.set(requestId, { resolve, timeout });
    send("editor:action-request", { requestId, ...request });
  });
}

function cancelPendingEditorActions() {
  for (const [requestId, pending] of pendingEditorActions) {
    clearTimeout(pending.timeout);
    pending.resolve({
      success: false,
      message: "The editor closed before it could complete the request."
    });
    pendingEditorActions.delete(requestId);
  }
}

function requestFileApproval(request) {
  if (!win || win.isDestroyed()) {
    return Promise.reject(new Error("Approval UI is unavailable."));
  }

  const requestId = crypto.randomUUID();
  return new Promise(resolve => {
    pendingFileApprovals.set(requestId, resolve);
    send("file-operation:approval-request", {
      requestId,
      ...request
    });
  });
}

function cancelPendingFileApprovals() {
  for (const [requestId, resolve] of pendingFileApprovals) {
    resolve(false);
    send("file-operation:approval-cancelled", { requestId });
  }
  pendingFileApprovals.clear();
}

const ideMcpServer = new IdeMcpServer(
  () => projectDirectory,
  requestFileApproval,
  operation => send("file-operation:applied", operation),
  event => send("command:event", event),
  requestEditorAction,
  event => send("tool-activity:event", event),
  () => claudeSession?.sessionId || null
);

let ideMcpEndpoint = null;

claudeSession = new ClaudeSession(send);

ipcMain.handle("claude:start", async (_, resumeSessionId) => {
  if (
    resumeSessionId !== undefined &&
    !ClaudeChatStore.isValidSessionId(resumeSessionId)
  ) {
    throw new Error("Invalid Claude session ID.");
  }

  if (!ideMcpEndpoint) {
    if (!ideMcpStartPromise) {
      ideMcpStartPromise = ideMcpServer.start()
        .then(endpoint => {
          ideMcpEndpoint = endpoint;
          return endpoint;
        })
        .finally(() => {
          ideMcpStartPromise = null;
        });
    }
    await ideMcpStartPromise;
  }
  return claudeSession.start(projectDirectory, ideMcpEndpoint, resumeSessionId);
});

ipcMain.handle("claude:send", (_, message) => {
  if (typeof message !== "string" || !message.trim()) {
    throw new Error("Message cannot be empty.");
  }

  claudeSession.sendMessage(message);
  return true;
});

ipcMain.handle("claude:interrupt", async () => {
  cancelPendingFileApprovals();
  ideMcpServer.cancelAllCommands();
  return claudeSession.interrupt();
});

ipcMain.handle("claude:stop", async () => {
  cancelPendingFileApprovals();
  cancelPendingEditorActions();
  ideMcpServer.cancelAllCommands();
  return await claudeSession.stop();
});

ipcMain.handle("claude:chats:list", async (event, projectPath) => {
  assertChatSessionRenderer(event);
  return chatStore.list(projectPath);
});

ipcMain.handle("claude:chats:save", async (event, session) => {
  assertChatSessionRenderer(event);
  return chatStore.save(session);
});

ipcMain.handle("claude:chats:delete", async (event, sessionId, projectPath) => {
  assertChatSessionRenderer(event);
  return chatStore.delete(sessionId, projectPath);
});

ipcMain.handle("link:open-external", async (event, href) => {
  if (
    !win ||
    win.isDestroyed() ||
    event.sender !== win.webContents ||
    typeof href !== "string" ||
    href.length > 4096
  ) {
    throw new Error("Invalid external link request.");
  }

  let url;
  try {
    url = new URL(href);
  } catch {
    throw new Error("This link is not a valid web URL.");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error("Only HTTP and HTTPS links can be opened.");
  }

  await electronShell.openExternal(url.href);
  return true;
});

ipcMain.handle("file-operation:approval-response", (event, requestId, approved) => {
  if (
    event.sender !== win?.webContents ||
    typeof requestId !== "string" ||
    typeof approved !== "boolean"
  ) {
    throw new Error("Invalid file approval response.");
  }

  const resolve = pendingFileApprovals.get(requestId);
  if (!resolve) return false;

  pendingFileApprovals.delete(requestId);
  resolve(approved);
  return true;
});

ipcMain.handle("editor:action-response", (event, requestId, result) => {
  if (
    event.sender !== win?.webContents ||
    typeof requestId !== "string" ||
    !result ||
    typeof result.success !== "boolean" ||
    (result.message !== undefined && typeof result.message !== "string") ||
    (result.files !== undefined &&
      (!Array.isArray(result.files) ||
        result.files.some(file =>
          !file ||
          typeof file.path !== "string" ||
          typeof file.active !== "boolean" ||
          typeof file.dirty !== "boolean" ||
          typeof file.deletedOnDisk !== "boolean"
        )))
  ) {
    throw new Error("Invalid editor action response.");
  }

  const pending = pendingEditorActions.get(requestId);
  if (!pending) return false;

  pendingEditorActions.delete(requestId);
  clearTimeout(pending.timeout);
  pending.resolve(result);
  return true;
});

ipcMain.handle("command:cancel", (event, runId) => {
  if (
    event.sender !== win?.webContents ||
    typeof runId !== "string"
  ) {
    throw new Error("Invalid command cancellation request.");
  }

  return ideMcpServer.cancelCommand(runId);
});

const safeEnv = {
  ...process.env,
  PATH: [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    process.env.PATH || ""
  ].join(":")
};

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 950,
    minWidth: 1000,
    minHeight: 650,
    backgroundColor: "#101116",
    title: "FreeCode Studio",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  if (!app.isPackaged) {
  win.loadURL("http://127.0.0.1:5173");
} else {
    win.loadFile(path.join(__dirname, "../dist/index.html"));
  }

  win.on("closed", () => {
    cancelPendingFileApprovals();
    cancelPendingEditorActions();
    win = null;
  });
}

function quoteShell(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function stopProcess(proc) {
  if (proc) {
    proc.kill();
  }
}

function insideProject(relativePath) {
  const resolved = path.resolve(projectDirectory, relativePath);
  const relative = path.relative(projectDirectory, resolved);

  if (
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("Path outside project is not allowed");
  }

  return resolved;
}

function send(channel, data) {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, data);
  }
}

ipcMain.handle("project:select", async () => {
  const result = await dialog.showOpenDialog(win, {
    properties: ["openDirectory", "createDirectory"]
  });

  if (result.canceled || !result.filePaths[0]) {
    return null;
  }

  projectDirectory = result.filePaths[0];

  return projectDirectory;
});

ipcMain.handle("project:get", () => projectDirectory);

ipcMain.handle("files:list", async (_, relativePath = ".") => {
  const dir = insideProject(relativePath);
  const entries = await fs.readdir(dir, {
    withFileTypes: true
  });

  return entries
    .filter(entry => !entry.name.startsWith("."))
    .map(entry => ({
      name: entry.name,
      path: path.posix.join(relativePath, entry.name),
      directory: entry.isDirectory()
    }))
    .sort((a, b) => {
      if (a.directory !== b.directory) {
        return a.directory ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
});

ipcMain.handle("files:read", async (_, relativePath) => {
  const file = insideProject(relativePath);
  const stat = await fs.lstat(file);

  if (!stat.isFile() || stat.size > 2_000_000) {
    throw new Error("Unsupported file or file too large");
  }

  return fs.readFile(file, "utf8");
});

ipcMain.handle("files:write", async (_, relativePath, content) => {
  const file = insideProject(relativePath);
  const stat = await fs.lstat(path.dirname(file));

  if (!stat.isDirectory()) {
    throw new Error("Invalid parent directory");
  }

  await fs.writeFile(file, content, "utf8");
  return true;
});

ipcMain.handle("agent:start", async () => {
  stopProcess(agent);

  agent = pty.spawn("/bin/zsh", ["-l"], {
    name: "xterm-256color",
    cols: 110,
    rows: 28,
    cwd: projectDirectory,
    env: safeEnv
  });

  agent.onData(data => send("agent:data", data));
  agent.onExit(event => {
    send("agent:exit", event);
    agent = null;
  });

  agent.write(
    `cd ${quoteShell(projectDirectory)} && npx freellmapi launch --url http://127.0.0.1:31415\r`
  );

  return true;
});

ipcMain.on("agent:input", (_, data) => {
  agent?.write(data);
});

ipcMain.on("agent:resize", (_, size) => {
  if (agent && size.cols > 0 && size.rows > 0) {
    agent.resize(size.cols, size.rows);
  }
});

ipcMain.handle("agent:stop", () => {
  stopProcess(agent);
  agent = null;
  return true;
});

ipcMain.handle("shell:start", () => {
  stopProcess(shell);

  shell = pty.spawn("/bin/zsh", ["-l"], {
    name: "xterm-256color",
    cols: 110,
    rows: 12,
    cwd: projectDirectory,
    env: safeEnv
  });

  shell.onData(data => send("shell:data", data));
  shell.onExit(event => {
    send("shell:exit", event);
    shell = null;
  });

  return true;
});

ipcMain.on("shell:input", (_, data) => {
  shell?.write(data);
});

ipcMain.on("shell:resize", (_, size) => {
  if (shell && size.cols > 0 && size.rows > 0) {
    shell.resize(size.cols, size.rows);
  }
});

ipcMain.handle("shell:stop", () => {
  stopProcess(shell);
  shell = null;
  return true;
});

app.whenReady().then(createWindow);

app.on("before-quit", () => {
  cancelPendingFileApprovals();
  cancelPendingEditorActions();
  stopProcess(agent);
  stopProcess(shell);
  claudeSession?.stop();
  ideMcpServer.stop();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
