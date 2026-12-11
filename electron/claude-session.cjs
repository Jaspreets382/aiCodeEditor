
const { spawn, execFileSync } = require("child_process");
const { safeStorage, app } = require("electron");
const path = require("path");
const os = require("os");
const fs = require("fs/promises");
const crypto = require("crypto");

const GATEWAY_URL = "http://127.0.0.1:31415";
const KEY_FILE = "freellmapi-key.enc";

class ClaudeSession {
  constructor(send) {
    this.send = send;
    this.process = null;
    this.sessionId = null;
    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    this.startPromise = null;
    this.stopPromise = null;
    this.pendingControlRequests = new Map();
  }

  emit(type, data = {}) {
    this.send("claude:event", {
      type,
      ...data
    });
  }

  async getKey() {
    const keyPath = path.join(app.getPath("userData"), KEY_FILE);

    if (safeStorage.isEncryptionAvailable()) {
      try {
        const encrypted = await fs.readFile(keyPath);
        return safeStorage.decryptString(encrypted);
      } catch {
        // No saved key. Ask for one below.
      }
    } else {
      throw new Error("Secure credential storage is unavailable.");
    }

    const script =
      'display dialog "Enter your FreeLLMAPI unified API key:" ' +
      'default answer "" with hidden answer ' +
      'buttons {"Cancel", "Continue"} default button "Continue"';

    let result;

    try {
      result = execFileSync("/usr/bin/osascript", ["-e", script], {
        encoding: "utf8"
      });
    } catch {
      throw new Error("API key entry was cancelled.");
    }

    const match = result.match(/text returned:(.*)$/s);
    const key = match?.[1]?.trim();

    if (!key) {
      throw new Error("An API key is required.");
    }

    const encrypted = safeStorage.encryptString(key);
    await fs.mkdir(path.dirname(keyPath), { recursive: true });
    await fs.writeFile(keyPath, encrypted);

    return key;
  }

  findClaude() {
    const env = {
      ...process.env,
      PATH: [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        process.env.PATH || ""
      ].join(":")
    };

    try {
      return execFileSync("/bin/zsh", ["-lc", "command -v claude"], {
        encoding: "utf8",
        env
      }).trim();
    } catch {
      throw new Error(
        "Claude Code was not found. Install it and make sure `claude` works in Terminal."
      );
    }
  }

  async start(projectDirectory, ideMcpEndpoint, resumeSessionId) {
    if (this.process || this.startPromise) {
      throw new Error("A Claude session is already running.");
    }

    const startPromise = this.startSession(
      projectDirectory,
      ideMcpEndpoint,
      resumeSessionId
    );
    this.startPromise = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.startPromise === startPromise) {
        this.startPromise = null;
      }
    }
  }

  async startSession(projectDirectory, ideMcpEndpoint, resumeSessionId) {
    if (!projectDirectory) {
      throw new Error("Select a project before starting Claude.");
    }

    this.emit("starting");

    try {
      const key = await this.getKey();

      const freellmapi = await import("freellmapi");

      const rosters = await freellmapi.catalogs(GATEWAY_URL, key);

      const env = freellmapi.claudeLaunchEnv(
        {
          url: GATEWAY_URL,
          profile: "default"
        },
        key,
        rosters.available,
        process.env,
        os.homedir(),
        rosters.full
      );
      

      env.PATH = [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        process.env.PATH || ""
      ].join(":");

      const claudePath = this.findClaude();

      this.sessionId = resumeSessionId || crypto.randomUUID();
      this.stdoutBuffer = "";
      this.stderrBuffer = "";

      const args = [
        "--print",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--include-partial-messages",
        "--verbose",
        "--tools", "",
        "--allowedTools",
        "mcp__freecode__list_files",
        "mcp__freecode__read_file",
        "mcp__freecode__get_open_files",
        "mcp__freecode__open_file",
        "mcp__freecode__close_file",
        "mcp__freecode__create_file",
        "mcp__freecode__edit_file",
        "mcp__freecode__delete_file",
        "mcp__freecode__run_command",
        "--strict-mcp-config",
        "--mcp-config", JSON.stringify({
          mcpServers: {
            freecode: {
              type: "http",
              url: ideMcpEndpoint.url,
              headers: {
                Authorization: `Bearer ${ideMcpEndpoint.token}`
              }
            }
          }
        }),
        ...(resumeSessionId
          ? ["--resume", resumeSessionId]
          : ["--session-id", this.sessionId])
      ];

      this.process = spawn(claudePath, args, {
        cwd: projectDirectory,
        env,
        stdio: ["pipe", "pipe", "pipe"]
      });

      this.process.stdout.on("data", chunk => {
        this.handleStdout(chunk.toString());
      });

      this.process.stderr.on("data", chunk => {
        this.handleStderr(chunk.toString());
      });

      this.process.on("error", error => {
        this.emit("error", {
          message: error.message
        });
      });

      this.process.on("close", (code, signal) => {
        this.process = null;
        this.rejectPendingControlRequests(
          new Error("Claude session ended before the control request completed.")
        );

        this.emit("exit", {
          code,
          signal,
          sessionId: this.sessionId
        });
      });

      this.emit("started", {
        sessionId: this.sessionId
      });

      return {
        sessionId: this.sessionId
      };
    } catch (error) {
      this.process = null;

      this.emit("error", {
        message: error.message || String(error)
      });

      throw error;
    }
  }

  handleStdout(chunk) {
    this.stdoutBuffer += chunk;

    const lines = this.stdoutBuffer.split("\n");
    this.stdoutBuffer = lines.pop() || "";

    for (const line of lines) {
      if (!line.trim()) continue;

      try {
        const event = JSON.parse(line);
        if (event.type === "control_response") {
          this.handleControlResponse(event);
        }

        this.emit("message", {
          event
        });
      } catch {
        this.emit("output", {
          text: line
        });
      }
    }
  }

  handleControlResponse(event) {
    const response = event.response;
    const pending = this.pendingControlRequests.get(response?.request_id);
    if (!pending) return;

    this.pendingControlRequests.delete(response.request_id);
    clearTimeout(pending.timeout);
    if (response.subtype === "success") {
      pending.resolve(true);
    } else {
      pending.reject(new Error(response.error || "Claude did not accept the interrupt request."));
    }
  }

  rejectPendingControlRequests(error) {
    for (const [requestId, pending] of this.pendingControlRequests) {
      clearTimeout(pending.timeout);
      pending.reject(error);
      this.pendingControlRequests.delete(requestId);
    }
  }

  interrupt() {
    const process = this.process;
    if (!process || !process.stdin.writable) {
      return Promise.resolve(false);
    }

    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingControlRequests.delete(requestId);
        reject(new Error("Claude did not acknowledge the interrupt request."));
      }, 10000);

      this.pendingControlRequests.set(requestId, {
        resolve,
        reject,
        timeout
      });

      process.stdin.write(JSON.stringify({
        type: "control_request",
        request_id: requestId,
        request: {
          subtype: "interrupt",
          cancel_queued: true
        }
      }) + "\n", error => {
        if (!error) return;
        const pending = this.pendingControlRequests.get(requestId);
        if (!pending) return;
        this.pendingControlRequests.delete(requestId);
        clearTimeout(pending.timeout);
        reject(error);
      });
    });
  }

  handleStderr(chunk) {
    this.stderrBuffer += chunk;

    const lines = this.stderrBuffer.split("\n");
    this.stderrBuffer = lines.pop() || "";

    for (const line of lines) {
      if (line.trim()) {
        this.emit("stderr", {
          text: line
        });
      }
    }
  }

  sendMessage(content) {
    if (!this.process || !this.process.stdin.writable) {
      throw new Error("Claude session is not running.");
    }

    const message = {
      type: "user",
      message: {
        role: "user",
        content
      }
    };

    this.process.stdin.write(JSON.stringify(message) + "\n");
  }

  stop() {
    const process = this.process;
    if (!process) return Promise.resolve(false);
    if (this.stopPromise) return this.stopPromise;

    this.stopPromise = new Promise(resolve => {
      const forceKill = setTimeout(() => {
        if (this.process === process && process.exitCode === null) {
          process.kill("SIGKILL");
        }
      }, 5000);

      process.once("close", () => {
        clearTimeout(forceKill);
        resolve(true);
      });
      process.kill("SIGTERM");
    }).finally(() => {
      this.stopPromise = null;
    });

    return this.stopPromise;
  }

}

module.exports = ClaudeSession;
