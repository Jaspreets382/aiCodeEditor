
const {
  contextBridge,
  ipcRenderer
} = require("electron");

contextBridge.exposeInMainWorld("studio", {
  selectProject: () =>
    ipcRenderer.invoke("project:select"),

  getProject: () =>
    ipcRenderer.invoke("project:get"),

  listFiles: (directory) =>
    ipcRenderer.invoke("files:list", directory),

  readFile: (file) =>
    ipcRenderer.invoke("files:read", file),

  writeFile: (file, content) =>
    ipcRenderer.invoke("files:write", file, content),

  startAgent: () =>
    ipcRenderer.invoke("agent:start"),

  stopAgent: () =>
    ipcRenderer.invoke("agent:stop"),

  sendAgentInput: data =>
    ipcRenderer.send("agent:input", data),

  resizeAgent: size =>
    ipcRenderer.send("agent:resize", size),

  startShell: () =>
    ipcRenderer.invoke("shell:start"),

  stopShell: () =>
    ipcRenderer.invoke("shell:stop"),

  sendShellInput: data =>
    ipcRenderer.send("shell:input", data),

  resizeShell: size =>
    ipcRenderer.send("shell:resize", size),

  onAgentData: callback => {
    const listener = (_, data) => callback(data);
    ipcRenderer.on("agent:data", listener);
    return () => ipcRenderer.removeListener("agent:data", listener);
  },

  onShellData: callback => {
    const listener = (_, data) => callback(data);
    ipcRenderer.on("shell:data", listener);
    return () => ipcRenderer.removeListener("shell:data", listener);
  },

  onAgentExit: callback => {
    const listener = (_, event) => callback(event);
    ipcRenderer.on("agent:exit", listener);
    return () => ipcRenderer.removeListener("agent:exit", listener);
  },
  startClaude: sessionId =>
    sessionId
      ? ipcRenderer.invoke("claude:start", sessionId)
      : ipcRenderer.invoke("claude:start"),

sendClaudeMessage: message =>
  ipcRenderer.invoke("claude:send", message),

stopClaude: () =>
  ipcRenderer.invoke("claude:stop"),

interruptClaude: () =>
  ipcRenderer.invoke("claude:interrupt"),

getClaudeChatSessions: projectPath =>
  ipcRenderer.invoke("claude:chats:list", projectPath),

saveClaudeChatSession: session =>
  ipcRenderer.invoke("claude:chats:save", session),

deleteClaudeChatSession: (sessionId, projectPath) =>
  ipcRenderer.invoke("claude:chats:delete", sessionId, projectPath),

openExternalLink: href =>
  ipcRenderer.invoke("link:open-external", href),

respondToFileApproval: (requestId, approved) =>
  ipcRenderer.invoke("file-operation:approval-response", requestId, approved),

onFileApprovalRequest: callback => {
  const listener = (_, request) => callback(request);
  ipcRenderer.on("file-operation:approval-request", listener);

  return () =>
    ipcRenderer.removeListener("file-operation:approval-request", listener);
},

onFileApprovalCancelled: callback => {
  const listener = (_, request) => callback(request);
  ipcRenderer.on("file-operation:approval-cancelled", listener);

  return () =>
    ipcRenderer.removeListener("file-operation:approval-cancelled", listener);
},

onFileOperationApplied: callback => {
  const listener = (_, operation) => callback(operation);
  ipcRenderer.on("file-operation:applied", listener);

  return () =>
    ipcRenderer.removeListener("file-operation:applied", listener);
},

respondToEditorAction: (requestId, result) =>
  ipcRenderer.invoke("editor:action-response", requestId, result),

onEditorActionRequest: callback => {
  const listener = (_, request) => callback(request);
  ipcRenderer.on("editor:action-request", listener);

  return () =>
    ipcRenderer.removeListener("editor:action-request", listener);
},

cancelCommand: runId =>
  ipcRenderer.invoke("command:cancel", runId),

onCommandEvent: callback => {
  const listener = (_, event) => callback(event);
  ipcRenderer.on("command:event", listener);

  return () =>
    ipcRenderer.removeListener("command:event", listener);
},

onToolActivityEvent: callback => {
  const listener = (_, event) => callback(event);
  ipcRenderer.on("tool-activity:event", listener);

  return () =>
    ipcRenderer.removeListener("tool-activity:event", listener);
},

onClaudeEvent: callback => {
  const listener = (_, event) => callback(event);
  ipcRenderer.on("claude:event", listener);

  return () =>
    ipcRenderer.removeListener("claude:event", listener);
}
});
