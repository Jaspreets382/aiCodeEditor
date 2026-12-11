const http = require("http");
const crypto = require("crypto");
const path = require("path");
const { spawn } = require("child_process");
const { constants: fsConstants } = require("fs");
const fs = require("fs/promises");

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const {
  StreamableHTTPServerTransport
} = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { isInitializeRequest } = require("@modelcontextprotocol/sdk/types.js");
const z = require("zod/v4");

class IdeMcpServer {
  constructor(
    getProjectDirectory,
    requestApproval,
    notifyApplied,
    notifyCommandEvent,
    requestEditorAction = async () => ({
      success: false,
      message: "Editor UI is unavailable."
    }),
    notifyToolActivity = () => {},
    getSessionId = () => null
  ) {
    this.getProjectDirectory = getProjectDirectory;
    this.requestApproval = requestApproval;
    this.notifyApplied = notifyApplied;
    this.notifyCommandEvent = notifyCommandEvent;
    this.requestEditorAction = requestEditorAction;
    this.notifyToolActivity = notifyToolActivity;
    this.getSessionId = getSessionId;
    this.server = null;
    this.httpServer = null;
    this.sessions = new Map();
    this.activeCommands = new Map();
    this.token = crypto.randomBytes(32).toString("hex");
  }

  activityPath(relativePath) {
    if (
      typeof relativePath !== "string" ||
      !relativePath.trim() ||
      path.isAbsolute(relativePath) ||
      relativePath.split(/[\\/]/).includes("..")
    ) {
      return "invalid project path";
    }

    return relativePath
      .replace(/\\/g, "/")
      .replace(/[\x00-\x1f\x7f]/g, "?")
      .slice(0, 180);
  }

  async trackToolActivity(tool, summary, operation) {
    const id = crypto.randomUUID();
    const startedAt = Date.now();
    const event = {
      id,
      tool,
      summary: summary.slice(0, 220),
      status: "running",
      startedAt
    };

    this.notifyToolActivity(event);
    try {
      const result = await operation();
      const resultText = result?.content?.find(item => item.type === "text")?.text || "";
      const status = result?.isError
        ? /\brejected\b/i.test(resultText)
          ? "rejected"
          : "failed"
        : "succeeded";

      this.notifyToolActivity({
        ...event,
        status,
        durationMs: Date.now() - startedAt
      });
      return result;
    } catch (error) {
      this.notifyToolActivity({
        ...event,
        status: "failed",
        durationMs: Date.now() - startedAt
      });
      throw error;
    }
  }

  async start() {
    await new Promise((resolve, reject) => {
      this.httpServer = http.createServer((request, response) => {
        this.handleRequest(request, response).catch(error => {
          if (!response.headersSent) {
            response.writeHead(500, { "Content-Type": "application/json" });
          }
          response.end(JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: error.message || "Internal server error"
            },
            id: null
          }));
        });
      });

      this.httpServer.once("error", reject);
      this.httpServer.listen(0, "127.0.0.1", resolve);
    });

    const address = this.httpServer.address();
    return {
      url: `http://127.0.0.1:${address.port}/mcp`,
      token: this.token
    };
  }

  async stop() {
    this.cancelAllCommands();

    for (const session of this.sessions.values()) {
      await session.transport.close();
    }
    this.sessions.clear();

    if (this.httpServer) {
      await new Promise(resolve => this.httpServer.close(resolve));
      this.httpServer = null;
    }
  }

  getServer() {
    const server = new McpServer({
      name: "freecode-studio",
      version: "1.0.0"
    });

    server.registerTool("list_files", {
      title: "List project files",
      description: "Lists files and directories within the currently selected project.",
      inputSchema: {
        path: z.string().optional().describe("Project-relative directory path")
      },
      annotations: {
        title: "List project files",
        readOnlyHint: true,
        openWorldHint: false
      }
    }, async ({ path: relativePath = "." }) =>
      this.trackToolActivity(
        "list_files",
        `List ${this.activityPath(relativePath)}`,
        async () => {
          const entries = await this.listFiles(relativePath);
          return {
            content: [{
              type: "text",
              text: JSON.stringify(entries)
            }]
          };
        }
      )
    );

    server.registerTool("read_file", {
      title: "Read project file",
      description: "Reads a UTF-8 text file within the currently selected project.",
      inputSchema: {
        path: z.string().describe("Project-relative file path")
      },
      annotations: {
        title: "Read project file",
        readOnlyHint: true,
        openWorldHint: false
      }
    }, async ({ path: relativePath }) =>
      this.trackToolActivity(
        "read_file",
        `Read ${this.activityPath(relativePath)}`,
        async () => {
          const content = await this.readFile(relativePath);
          return {
            content: [{
              type: "text",
              text: content
            }]
          };
        }
      )
    );

    server.registerTool("get_open_files", {
      title: "Get open editor files",
      description: "Lists project files currently open in the editor, including which tab is active and whether it has unsaved changes.",
      inputSchema: {},
      annotations: {
        title: "Get open editor files",
        readOnlyHint: true,
        openWorldHint: false
      }
    }, async () =>
      this.trackToolActivity(
        "get_open_files",
        "Inspect open editor tabs",
        async () => {
          const result = await this.requestEditorAction({ action: "list" });
          if (!result.success) {
            throw new Error(result.message || "Could not read the open editor files.");
          }
          return {
            content: [{
              type: "text",
              text: JSON.stringify(result.files || [])
            }]
          };
        }
      )
    );

    server.registerTool("open_file", {
      title: "Open editor file",
      description: "Opens or activates a project file in the editor without changing its contents.",
      inputSchema: {
        path: z.string().describe("Project-relative path of the file to open")
      },
      annotations: {
        title: "Open editor file",
        openWorldHint: false
      }
    }, async ({ path: relativePath }) =>
      this.trackToolActivity(
        "open_file",
        `Open ${this.activityPath(relativePath)}`,
        async () => {
          const target = await this.resolveExistingFile(relativePath);
          const result = await this.requestEditorAction({
            action: "open",
            path: target.relativePath
          });
          if (!result.success) {
            throw new Error(result.message || `Could not open ${target.relativePath}.`);
          }
          return {
            content: [{
              type: "text",
              text: result.message || `Opened ${target.relativePath}.`
            }]
          };
        }
      )
    );

    server.registerTool("close_file", {
      title: "Close editor file",
      description: "Closes a project file tab. Unsaved changes require confirmation and are never silently discarded.",
      inputSchema: {
        path: z.string().describe("Project-relative path of the open file")
      },
      annotations: {
        title: "Close editor file",
        openWorldHint: false
      }
    }, async ({ path: relativePath }) =>
      this.trackToolActivity(
        "close_file",
        `Close ${this.activityPath(relativePath)}`,
        async () => {
          this.validateRelativePath(relativePath);
          const root = await this.projectRoot();
          const resolved = path.resolve(root, relativePath);
          this.assertInsideRoot(root, resolved);
          if (resolved === root) {
            throw new Error("A project file path is required.");
          }
          const normalizedPath = path.relative(root, resolved)
            .split(path.sep)
            .join("/");
          const result = await this.requestEditorAction({
            action: "close",
            path: normalizedPath
          });
          if (!result.success) {
            throw new Error(result.message || `Could not close ${normalizedPath}.`);
          }
          return {
            content: [{
              type: "text",
              text: result.message || `Closed ${normalizedPath}.`
            }]
          };
        }
      )
    );

    server.registerTool("create_file", {
      title: "Create project file",
      description: "Proposes a new UTF-8 file in the project. The user must approve before it is created; existing files are never overwritten.",
      inputSchema: {
        path: z.string().describe("Project-relative path for the new file"),
        content: z.string().describe("Complete UTF-8 content for the new file")
      },
      annotations: {
        title: "Create project file",
        openWorldHint: false
      }
    }, async ({ path: relativePath, content }) =>
      this.trackToolActivity(
        "create_file",
        `Create ${this.activityPath(relativePath)}`,
        async () => {
          const target = await this.resolveNewFile(relativePath);
          this.validateContent(content);
          await this.assertFileDoesNotExist(target.path);

          const approved = await this.requestApproval({
            operation: "create",
            path: target.relativePath,
            proposedContent: content
          });

          if (!approved) {
            return this.rejected("File creation was rejected.");
          }

          const currentTarget = await this.resolveNewFile(relativePath);
          if (
            currentTarget.root !== target.root ||
            currentTarget.path !== target.path
          ) {
            throw new Error("The selected project changed while approval was pending.");
          }
          await this.assertFileDoesNotExist(currentTarget.path);

          let handle;
          try {
            handle = await fs.open(
              currentTarget.path,
              fsConstants.O_WRONLY |
                fsConstants.O_CREAT |
                fsConstants.O_EXCL |
                fsConstants.O_NOFOLLOW,
              0o666
            );
            await handle.writeFile(content, "utf8");
          } catch (error) {
            if (error.code === "EEXIST") {
              throw new Error("File already exists; it was not overwritten.");
            }
            throw error;
          } finally {
            await handle?.close();
          }

          this.notifyApplied({
            operation: "create",
            path: currentTarget.relativePath
          });

          return {
            content: [{
              type: "text",
              text: `Created ${currentTarget.relativePath}.`
            }]
          };
        }
      )
    );

    server.registerTool("edit_file", {
      title: "Edit project file",
      description: "Proposes replacing a UTF-8 file's complete contents. The user must approve the change before it is applied.",
      inputSchema: {
        path: z.string().describe("Project-relative path of the existing file"),
        content: z.string().describe("Complete proposed UTF-8 file content")
      },
      annotations: {
        title: "Edit project file",
        openWorldHint: false
      }
    }, async ({ path: relativePath, content }) =>
      this.trackToolActivity(
        "edit_file",
        `Edit ${this.activityPath(relativePath)}`,
        async () => {
          this.validateContent(content);
          const target = await this.resolveExistingFile(relativePath);
          if (target.content === content) {
            return {
              content: [{
                type: "text",
                text: `No changes needed for ${target.relativePath}.`
              }]
            };
          }

          const approved = await this.requestApproval({
            operation: "edit",
            path: target.relativePath,
            currentContent: target.content,
            proposedContent: content
          });

          if (!approved) {
            return this.rejected("File edit was rejected.");
          }

          const currentTarget = await this.resolveExistingFile(relativePath);
          if (
            currentTarget.root !== target.root ||
            currentTarget.path !== target.path ||
            currentTarget.device !== target.device ||
            currentTarget.inode !== target.inode ||
            currentTarget.content !== target.content
          ) {
            throw new Error("File changed while approval was pending; no changes were applied.");
          }

          const handle = await fs.open(
            currentTarget.path,
            fsConstants.O_RDWR | fsConstants.O_NOFOLLOW
          );
          try {
            const openedStat = await handle.stat();
            const openedContent = await handle.readFile("utf8");
            if (
              !openedStat.isFile() ||
              openedStat.dev !== target.device ||
              openedStat.ino !== target.inode ||
              openedContent !== target.content
            ) {
              throw new Error("File changed while approval was pending; no changes were applied.");
            }

            await handle.truncate(0);
            const buffer = Buffer.from(content, "utf8");
            let offset = 0;
            while (offset < buffer.length) {
              const result = await handle.write(
                buffer,
                offset,
                buffer.length - offset,
                offset
              );
              if (result.bytesWritten === 0) {
                throw new Error("Could not finish writing the approved file contents.");
              }
              offset += result.bytesWritten;
            }
          } finally {
            await handle.close();
          }

          this.notifyApplied({
            operation: "edit",
            path: currentTarget.relativePath
          });

          return {
            content: [{
              type: "text",
              text: `Updated ${currentTarget.relativePath}.`
            }]
          };
        }
      )
    );

    server.registerTool("delete_file", {
      title: "Delete project file",
      description: "Requests explicit user approval to permanently delete a regular file in the project. Directories and symbolic links cannot be deleted.",
      inputSchema: {
        path: z.string().describe("Project-relative path of the file to delete")
      },
      annotations: {
        title: "Delete project file",
        destructiveHint: true,
        openWorldHint: false
      }
    }, async ({ path: relativePath }) =>
      this.trackToolActivity(
        "delete_file",
        `Delete ${this.activityPath(relativePath)}`,
        async () => {
          const target = await this.resolveDeletableFile(relativePath);
          const approved = await this.requestApproval({
            operation: "delete",
            path: target.relativePath,
            currentContent: target.content
          });

          if (!approved) {
            return this.rejected("File deletion was rejected.");
          }

          const currentTarget = await this.resolveDeletableFile(relativePath);
          if (
            currentTarget.root !== target.root ||
            currentTarget.path !== target.path ||
            currentTarget.device !== target.device ||
            currentTarget.inode !== target.inode ||
            currentTarget.content !== target.content
          ) {
            throw new Error("File changed while approval was pending; it was not deleted.");
          }

          await fs.unlink(currentTarget.path);
          this.notifyApplied({
            operation: "delete",
            path: currentTarget.relativePath
          });

          return {
            content: [{
              type: "text",
              text: `Deleted ${currentTarget.relativePath}.`
            }]
          };
        }
      )
    );

    server.registerTool("run_command", {
      title: "Run project command",
      description: "Requests user approval, then runs a program with arguments (without a shell) from the selected project directory. Every command requires approval. Commands may still access other files or the network, so review the exact command before approving.",
      inputSchema: {
        command: z.string().min(1).max(80).describe("Program name, without a path"),
        args: z.array(z.string().max(4096)).max(64).optional().describe("Program arguments"),
        timeout_ms: z.number().int().min(1000).max(300000).optional().describe("Timeout between 1 second and 5 minutes")
      },
      annotations: {
        title: "Run project command",
        openWorldHint: true
      }
    }, async ({ command, args = [], timeout_ms: timeoutMs = 120000 }) =>
      this.trackToolActivity(
        "run_command",
        `Run ${/^[A-Za-z0-9._+-]{1,80}$/.test(command) ? command : "program"}`,
        () => this.runCommand(command, args, timeoutMs)
      )
    );

    return server;
  }

  async runCommand(command, args, timeoutMs) {
    if (!/^[A-Za-z0-9._+-]+$/.test(command)) {
      throw new Error("Command must be a program name without a path.");
    }

    const restrictedCommands = new Set([
      "bash", "csh", "dash", "fish", "ksh", "sh", "tcsh", "zsh",
      "doas", "su", "sudo"
    ]);
    if (restrictedCommands.has(command.toLowerCase())) {
      throw new Error("Shell and privilege-escalation programs cannot be launched by this tool.");
    }

    if (Buffer.byteLength(JSON.stringify(args), "utf8") > 32768) {
      throw new Error("Command arguments are too large.");
    }

    if (this.activeCommands.size >= 3) {
      throw new Error("The maximum of three concurrent project commands has been reached.");
    }

    const root = await this.projectRoot();
    const approved = await this.requestApproval({
      operation: "command",
      command,
      args,
      cwd: root,
      timeoutMs
    });

    if (!approved) {
      return this.rejected("Command execution was rejected.");
    }

    if (await this.projectRoot() !== root) {
      throw new Error("The selected project changed while approval was pending.");
    }
    if (this.activeCommands.size >= 3) {
      throw new Error("The maximum of three concurrent project commands has been reached.");
    }

    return new Promise(resolve => {
      const runId = crypto.randomUUID();
      const child = spawn(command, args, {
        cwd: root,
        env: {
          PATH: process.env.PATH || "/usr/bin:/bin",
          HOME: root,
          LANG: process.env.LANG || "en_US.UTF-8",
          CI: "1"
        },
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      const state = {
        child,
        sessionId: this.getSessionId(),
        cancelled: false,
        timedOut: false,
        outputLimitReached: false,
        outputBytes: 0,
        stdout: "",
        stderr: ""
      };
      this.activeCommands.set(runId, state);

      this.notifyCommandEvent({
        type: "started",
        runId,
        sessionId: state.sessionId,
        command,
        args,
        cwd: root,
        timeoutMs
      });

      let timeout;
      let killTimeout;
      let settled = false;
      const signalProcess = signal => {
        if (child.pid && process.platform !== "win32") {
          try {
            process.kill(-child.pid, signal);
            return;
          } catch (error) {
            if (error.code !== "ESRCH") throw error;
          }
        }
        child.kill(signal);
      };
      const terminate = () => {
        signalProcess("SIGTERM");
        killTimeout = setTimeout(() => {
          if (this.activeCommands.has(runId)) {
            signalProcess("SIGKILL");
          }
        }, 2000);
      };
      const finish = (code, signal, spawnError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearTimeout(killTimeout);
        this.activeCommands.delete(runId);

        const result = {
          command,
          args,
          cwd: root,
          exit_code: code,
          signal,
          timed_out: state.timedOut,
          cancelled: state.cancelled,
          output_truncated: state.outputLimitReached,
          stdout: state.stdout,
          stderr: state.stderr,
          ...(spawnError ? { error: spawnError.message } : {})
        };
        this.notifyCommandEvent({
          type: "finished",
          runId,
          sessionId: state.sessionId,
          exitCode: code,
          signal,
          timedOut: state.timedOut,
          cancelled: state.cancelled,
          outputTruncated: state.outputLimitReached,
          error: spawnError?.message
        });
        resolve({
          isError:
            Boolean(spawnError) ||
            code !== 0 ||
            state.timedOut ||
            state.cancelled ||
            state.outputLimitReached,
          content: [{
            type: "text",
            text: JSON.stringify(result)
          }]
        });
      };
      const onOutput = (stream, chunk) => {
        if (state.outputLimitReached) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = 262144 - state.outputBytes;
        const accepted = buffer.subarray(0, Math.max(remaining, 0));
        const text = accepted.toString("utf8");
        state.outputBytes += accepted.length;
        if (stream === "stdout") state.stdout += text;
        else state.stderr += text;

        if (text) {
          this.notifyCommandEvent({
            type: "output",
            runId,
            sessionId: state.sessionId,
            stream,
            text
          });
        }

        if (accepted.length < buffer.length) {
          state.outputLimitReached = true;
          terminate();
        }
      };

      timeout = setTimeout(() => {
        state.timedOut = true;
        terminate();
      }, timeoutMs);

      child.stdout.on("data", chunk => onOutput("stdout", chunk));
      child.stderr.on("data", chunk => onOutput("stderr", chunk));
      child.once("error", error => finish(null, null, error));
      child.once("close", (code, signal) => finish(code, signal));
    });
  }

  cancelCommand(runId) {
    const state = this.activeCommands.get(runId);
    if (!state) return false;
    state.cancelled = true;

    if (state.child.pid && process.platform !== "win32") {
      try {
        process.kill(-state.child.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        state.child.kill("SIGTERM");
      }
    } else {
      state.child.kill("SIGTERM");
    }

    setTimeout(() => {
      if (!this.activeCommands.has(runId)) return;
      if (state.child.pid && process.platform !== "win32") {
        try {
          process.kill(-state.child.pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      } else {
        state.child.kill("SIGKILL");
      }
    }, 2000);

    return true;
  }

  cancelAllCommands() {
    let cancelled = 0;
    for (const runId of [...this.activeCommands.keys()]) {
      if (this.cancelCommand(runId)) cancelled += 1;
    }
    return cancelled;
  }

  async projectRoot() {
    const projectDirectory = this.getProjectDirectory();
    if (!projectDirectory) {
      throw new Error("Select a project before using project tools.");
    }

    return fs.realpath(projectDirectory);
  }

  assertInsideRoot(root, resolved) {
    const relative = path.relative(root, resolved);

    if (
      relative === ".." ||
      relative.startsWith(".." + path.sep) ||
      path.isAbsolute(relative)
    ) {
      throw new Error("Path outside project is not allowed.");
    }
  }

  validateRelativePath(relativePath) {
    if (
      typeof relativePath !== "string" ||
      !relativePath.trim() ||
      path.isAbsolute(relativePath)
    ) {
      throw new Error("A project-relative path is required.");
    }
    if (relativePath.split(/[\\/]/).includes("..")) {
      throw new Error("Parent-directory traversal is not allowed.");
    }
  }

  async insideProject(relativePath) {
    this.validateRelativePath(relativePath);
    const resolvedProject = await this.projectRoot();
    const resolved = path.resolve(resolvedProject, relativePath);
    this.assertInsideRoot(resolvedProject, resolved);

    try {
      const realResolved = await fs.realpath(resolved);
      this.assertInsideRoot(resolvedProject, realResolved);

      return realResolved;
    } catch (error) {
      if (error.code === "ENOENT") {
        throw new Error("Path does not exist.");
      }
      throw error;
    }
  }

  async resolveNewFile(relativePath) {
    this.validateRelativePath(relativePath);
    const root = await this.projectRoot();
    const resolved = path.resolve(root, relativePath);
    this.assertInsideRoot(root, resolved);
    if (resolved === root) {
      throw new Error("A file path is required.");
    }

    const parent = await fs.realpath(path.dirname(resolved));
    this.assertInsideRoot(root, parent);
    const parentStat = await fs.stat(parent);
    if (!parentStat.isDirectory()) {
      throw new Error("Parent path is not a directory.");
    }

    const target = path.join(parent, path.basename(resolved));
    return {
      root,
      path: target,
      relativePath: path.relative(root, target).split(path.sep).join("/")
    };
  }

  async resolveExistingFile(relativePath) {
    const root = await this.projectRoot();
    const file = await this.insideProject(relativePath);
    const stat = await fs.lstat(file);
    if (!stat.isFile()) {
      throw new Error("Path is not a regular file.");
    }
    if (stat.size > 2_000_000) {
      throw new Error("File is too large. Maximum size is 2 MB.");
    }

    return {
      root,
      path: file,
      relativePath: path.relative(root, file).split(path.sep).join("/"),
      content: await fs.readFile(file, "utf8"),
      device: stat.dev,
      inode: stat.ino
    };
  }

  async resolveDeletableFile(relativePath) {
    this.validateRelativePath(relativePath);
    const root = await this.projectRoot();
    const resolved = path.resolve(root, relativePath);
    this.assertInsideRoot(root, resolved);
    if (resolved === root) {
      throw new Error("A file path is required.");
    }

    const parent = await fs.realpath(path.dirname(resolved));
    this.assertInsideRoot(root, parent);
    const file = path.join(parent, path.basename(resolved));
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) {
      throw new Error("Symbolic links cannot be deleted with this tool.");
    }
    if (!stat.isFile()) {
      throw new Error("Only regular files can be deleted.");
    }
    if (stat.size > 2_000_000) {
      throw new Error("File is too large to preview for deletion.");
    }

    const handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const openedStat = await handle.stat();
      if (
        !openedStat.isFile() ||
        openedStat.dev !== stat.dev ||
        openedStat.ino !== stat.ino
      ) {
        throw new Error("File changed while being inspected; it was not deleted.");
      }

      return {
        root,
        path: file,
        relativePath: path.relative(root, file).split(path.sep).join("/"),
        content: await handle.readFile("utf8"),
        device: openedStat.dev,
        inode: openedStat.ino
      };
    } finally {
      await handle.close();
    }
  }

  validateContent(content) {
    if (typeof content !== "string") {
      throw new Error("File content must be text.");
    }
    if (Buffer.byteLength(content, "utf8") > 2_000_000) {
      throw new Error("File content is too large. Maximum size is 2 MB.");
    }
  }

  async assertFileDoesNotExist(file) {
    try {
      await fs.lstat(file);
      throw new Error("File already exists; it was not overwritten.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  rejected(message) {
    return {
      isError: true,
      content: [{ type: "text", text: message }]
    };
  }

  async listFiles(relativePath) {
    const directory = await this.insideProject(relativePath);
    const root = await this.projectRoot();
    const stat = await fs.stat(directory);

    if (!stat.isDirectory()) {
      throw new Error("Path is not a directory.");
    }

    const entries = await fs.readdir(directory, { withFileTypes: true });
    return entries
      .filter(entry => !entry.name.startsWith("."))
      .map(entry => ({
        name: entry.name,
        path: path.relative(
          root,
          path.join(directory, entry.name)
        ).split(path.sep).join("/"),
        directory: entry.isDirectory()
      }))
      .sort((a, b) => {
        if (a.directory !== b.directory) return a.directory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }

  async readFile(relativePath) {
    const file = await this.resolveExistingFile(relativePath);
    return file.content;
  }

  async readJsonBody(request) {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }

    if (!chunks.length) return undefined;

    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Error("Invalid JSON request body.");
    }
  }

  async handleRequest(request, response) {
    if (request.url !== "/mcp") {
      response.writeHead(404).end();
      return;
    }

    const authorization = request.headers.authorization;
    if (authorization !== `Bearer ${this.token}`) {
      response.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": "Bearer"
      });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized" },
        id: null
      }));
      return;
    }

    const sessionId = request.headers["mcp-session-id"];
    let session = sessionId ? this.sessions.get(sessionId) : null;
    let body;

    if (request.method === "POST") {
      body = await this.readJsonBody(request);
    }

    if (!session && request.method === "POST" && isInitializeRequest(body)) {
      let mcpServer;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: sessionId => {
          this.sessions.set(sessionId, {
            transport,
            mcpServer
          });
        }
      });
      mcpServer = this.getServer();

      transport.onclose = () => {
        if (transport.sessionId) {
          this.sessions.delete(transport.sessionId);
        }
      };

      await mcpServer.connect(transport);

      await transport.handleRequest(request, response, body);
      return;
    }

    if (!sessionId) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Missing MCP session ID" },
        id: null
      }));
      return;
    }

    if (!session) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32001, message: "MCP session not found" },
        id: null
      }));
      return;
    }

    await session.transport.handleRequest(request, response, body);
  }
}

module.exports = IdeMcpServer;
