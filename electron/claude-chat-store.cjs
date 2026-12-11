const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateSession(session) {
  if (
    !session ||
    typeof session !== "object" ||
    Array.isArray(session) ||
    typeof session.id !== "string" ||
    !SESSION_ID_PATTERN.test(session.id) ||
    typeof session.title !== "string" ||
    session.title.length > 256 ||
    typeof session.projectPath !== "string" ||
    !session.projectPath ||
    session.projectPath.length > 4096 ||
    !Number.isFinite(session.updatedAt) ||
    !Array.isArray(session.messages) ||
    session.messages.length > 10000 ||
    session.messages.some(message =>
      !message ||
      typeof message !== "object" ||
      !Number.isFinite(message.id) ||
      !["user", "assistant"].includes(message.role) ||
      typeof message.content !== "string" ||
      message.content.length > 2_000_000
    )
  ) {
    throw new Error("Invalid Claude chat session data.");
  }
}

class ClaudeChatStore {
  constructor(getStorePath) {
    this.getStorePath = getStorePath;
    this.queue = Promise.resolve();
  }

  static isValidSessionId(sessionId) {
    return typeof sessionId === "string" && SESSION_ID_PATTERN.test(sessionId);
  }

  enqueue(operation) {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => {});
    return result;
  }

  async read() {
    let contents;
    try {
      contents = await fs.readFile(this.getStorePath(), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }

    const sessions = JSON.parse(contents);
    if (!Array.isArray(sessions)) {
      throw new Error("Claude chat history file has an invalid format.");
    }
    sessions.forEach(validateSession);
    return sessions;
  }

  async write(sessions) {
    const storePath = this.getStorePath();
    await fs.mkdir(path.dirname(storePath), { recursive: true });
    const temporaryPath = `${storePath}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify(sessions), "utf8");
    await fs.rename(temporaryPath, storePath);
  }

  list(projectPath) {
    if (typeof projectPath !== "string" || projectPath.length > 4096) {
      throw new Error("Invalid project path for Claude chat history.");
    }
    return this.enqueue(async () =>
      (await this.read()).filter(session => session.projectPath === projectPath)
    );
  }

  save(session) {
    validateSession(session);
    return this.enqueue(async () => {
      const sessions = await this.read();
      const existingIndex = sessions.findIndex(item => item.id === session.id);
      if (
        existingIndex >= 0 &&
        sessions[existingIndex].projectPath !== session.projectPath
      ) {
        throw new Error("A Claude chat cannot be moved to a different project.");
      }

      if (existingIndex >= 0) sessions[existingIndex] = session;
      else sessions.unshift(session);
      await this.write(sessions);
      return true;
    });
  }

  delete(sessionId, projectPath) {
    if (
      !ClaudeChatStore.isValidSessionId(sessionId) ||
      typeof projectPath !== "string" ||
      projectPath.length > 4096
    ) {
      throw new Error("Invalid Claude chat deletion request.");
    }
    return this.enqueue(async () => {
      const sessions = await this.read();
      const remaining = sessions.filter(session =>
        session.id !== sessionId || session.projectPath !== projectPath
      );
      if (remaining.length === sessions.length) return false;
      await this.write(remaining);
      return true;
    });
  }
}

module.exports = ClaudeChatStore;
