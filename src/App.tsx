
import { useEffect, useRef, useState } from "react";
import Editor, { DiffEditor } from "@monaco-editor/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import TerminalView from "./components/TerminalView";
import AgentCommandTerminal, {
  type AgentCommandRun
} from "./components/AgentCommandTerminal";

import {
  FolderOpen,
  Folder,
  FileCode,
  Play,
  Plus,
  History,
  Trash2,
  Square,
  Terminal as TerminalIcon,
  Bot,
  Save,
  ChevronLeft,
  Send,
  MessageSquare,
  Loader2,
  AlertCircle,
  Check,
  X,
} from "lucide-react";

type Entry = {
  name: string;
  path: string;
  directory: boolean;
};

type ChatMessage = {
  id: number;
  role: "user" | "assistant";
  content: string;
  streaming?: boolean;
};

type ChatSession = {
  id: string;
  title: string;
  projectPath: string;
  updatedAt: number;
  messages: ChatMessage[];
};

type FileApprovalRequest = {
  requestId: string;
  operation: "create" | "edit" | "delete" | "command";
  path?: string;
  currentContent?: string;
  proposedContent?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
};

type AppliedFileOperation = {
  operation: "create" | "edit" | "delete";
  path: string;
};

type EditorFile = {
  path: string;
  code: string;
  savedCode: string;
  externalFileContent?: string;
  deletedOnDisk?: boolean;
};

type CommandRunEvent = {
  type: "started" | "output" | "finished";
  runId: string;
  sessionId?: string | null;
  command?: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  stream?: "stdout" | "stderr";
  text?: string;
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  cancelled?: boolean;
  outputTruncated?: boolean;
  error?: string;
};

type CommandRun = AgentCommandRun;

type ToolActivityEvent = {
  id: string;
  tool: string;
  summary: string;
  status: "running" | "succeeded" | "failed" | "rejected";
  startedAt: number;
  durationMs?: number;
};

type ToolActivity = ToolActivityEvent;

type ClaudeStatus =
  | "stopped"
  | "starting"
  | "ready"
  | "generating"
  | "interrupting"
  | "stopping"
  | "error";

type ClaudeEvent = {
  type: string;
  message?: string;
  sessionId?: string;
  code?: number | null;
  signal?: string | null;
  event?: unknown;
  text?: string;
  [key: string]: unknown;
};

const LEGACY_CHAT_SESSIONS_STORAGE_KEY = "freecode-studio:claude-sessions:v1";

function loadLegacyChatSessions(): ChatSession[] {
  try {
    const stored = localStorage.getItem(LEGACY_CHAT_SESSIONS_STORAGE_KEY);
    if (!stored) return [];
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];

    return parsed.filter((session): session is ChatSession =>
      session &&
      typeof session.id === "string" &&
      typeof session.title === "string" &&
      typeof session.projectPath === "string" &&
      typeof session.updatedAt === "number" &&
      Array.isArray(session.messages) &&
      session.messages.every((message: ChatMessage) =>
        message &&
        typeof message.id === "number" &&
        (message.role === "user" || message.role === "assistant") &&
        typeof message.content === "string"
      )
    ).map(session => ({
      ...session,
      messages: session.messages.map(message => ({
        ...message,
        streaming: false
      }))
    }));
  } catch {
    return [];
  }
}

function getEditorLanguage(path: string) {
  if (path.endsWith(".tsx") || path.endsWith(".ts")) return "typescript";
  if (path.endsWith(".json")) return "json";
  if (path.endsWith(".css")) return "css";
  if (path.endsWith(".html")) return "html";
  return "javascript";
}

export default function App() {
  const [project, setProject] = useState("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [directory, setDirectory] = useState(".");
  const [openFiles, setOpenFiles] = useState<EditorFile[]>([]);
  const [activeFilePath, setActiveFilePath] = useState("");
  const [fileNotice, setFileNotice] = useState("");

  const [agentRunning, setAgentRunning] = useState(false);
  const [shellRunning, setShellRunning] = useState(false);
  const [terminalVisible, setTerminalVisible] = useState(true);
  const [developerTerminalTab, setDeveloperTerminalTab] =
    useState<"shell" | "ai">("shell");

  const [claudeStatus, setClaudeStatus] = useState<ClaudeStatus>("stopped");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatSessions, setChatSessions] = useState<ChatSession[]>([]);
  const [activeChatSessionId, setActiveChatSessionId] = useState<string | null>(null);
  const [messageInput, setMessageInput] = useState("");
  const [chatMode, setChatMode] = useState<"chat" | "terminal">("chat");
  const [claudeError, setClaudeError] = useState("");
  const [approvalRequests, setApprovalRequests] = useState<FileApprovalRequest[]>([]);
  const [commandRuns, setCommandRuns] = useState<CommandRun[]>([]);
  const [aiCommandRuns, setAiCommandRuns] = useState<CommandRun[]>([]);
  const [toolActivities, setToolActivities] = useState<ToolActivity[]>([]);

  const activeFile = openFiles.find(item => item.path === activeFilePath);
  const file = activeFile?.path || "";
  const code = activeFile?.code || "";
  const externalFileUpdate = activeFile?.externalFileContent !== undefined
    ? { path: activeFile.path, content: activeFile.externalFileContent }
    : null;

  const chatEndRef = useRef<HTMLDivElement>(null);
  const messageInputRef = useRef<HTMLTextAreaElement>(null);
  const chatSessionsRef = useRef<ChatSession[]>([]);
  const deletedChatSessionIdsRef = useRef(new Set<string>());
  const savedMessagesRef = useRef(new Map<string, string>());
  const savedChatAtRef = useRef(new Map<string, number>());
  const activeChatSessionIdRef = useRef<string | null>(null);
  const claudeStartLockRef = useRef(false);
  const claudeInterruptLockRef = useRef(false);
  const fileOperationAppliedRef = useRef<
    (operation: AppliedFileOperation) => void
  >(() => {});
  const editorActionRequestRef = useRef<
    (request: { requestId: string; action: "list" | "open" | "close"; path?: string }) => Promise<void>
  >(async () => {});

  function updateOpenFile(filePath: string, changes: Partial<EditorFile>) {
    setOpenFiles(previous =>
      previous.map(item =>
        item.path === filePath ? { ...item, ...changes } : item
      )
    );
  }

  function updateActiveFile(changes: Partial<EditorFile>) {
    if (activeFilePath) updateOpenFile(activeFilePath, changes);
  }

  function closeFile(filePath: string, discardChanges = false) {
    const index = openFiles.findIndex(item => item.path === filePath);
    if (index < 0) return false;

    const tab = openFiles[index];
    if (
      tab.code !== tab.savedCode &&
      !discardChanges &&
      !window.confirm(`Close ${filePath} and discard its unsaved changes?`)
    ) {
      return false;
    }

    setOpenFiles(previous => previous.filter(item => item.path !== filePath));
    if (activeFilePath === filePath) {
      const nextFile = openFiles[index - 1] || openFiles[index + 1];
      setActiveFilePath(nextFile?.path || "");
    }
    setFileNotice("");
    return true;
  }

  fileOperationAppliedRef.current = async operation => {
    try {
      await refreshFiles(directory);

      const openedFile = openFiles.find(item => item.path === operation.path);
      if (operation.operation === "delete") {
        if (openedFile) {
          if (openedFile.code !== openedFile.savedCode) {
            updateOpenFile(operation.path, { deletedOnDisk: true });
            if (file === operation.path) {
              setFileNotice(
                `Claude deleted ${operation.path}. Unsaved editor text was preserved.`
              );
            }
          } else {
            closeFile(operation.path, true);
            setFileNotice(`Claude deleted ${operation.path}.`);
          }
        } else {
          setFileNotice(`Claude deleted ${operation.path}.`);
        }
        return;
      }

      if (operation.operation === "edit" && openedFile) {
        const updatedContent = await window.studio.readFile(operation.path);
        if (openedFile.code === openedFile.savedCode) {
          updateOpenFile(operation.path, {
            code: updatedContent,
            savedCode: updatedContent,
            externalFileContent: undefined
          });
        } else {
          updateOpenFile(operation.path, {
            externalFileContent: updatedContent
          });
          if (file === operation.path) {
            setFileNotice(
              `Claude updated ${operation.path} on disk. Resolve the unsaved editor changes before saving.`
            );
          }
        }
      } else {
        const action = {
          create: "created",
          edit: "updated",
          delete: "deleted"
        }[operation.operation];
        setFileNotice(`Claude ${action} ${operation.path}.`);
      }
    } catch (error) {
      setClaudeError(String(error));
    }
  };

  async function refreshFiles(folder = ".") {
    const result = await window.studio.listFiles(folder);
    setEntries(result);
    setDirectory(folder);
  }

  async function selectProject() {
    if (
      openFiles.some(item => item.code !== item.savedCode) &&
      !window.confirm("Close the open files and discard their unsaved changes?")
    ) {
      return;
    }

    const result = await window.studio.selectProject();

    if (result) {
      setProject(result);
      setOpenFiles([]);
      setActiveFilePath("");
      setFileNotice("");
      await refreshFiles(".");
    }
  }

  async function openFilePath(filePath: string) {
    const existingFile = openFiles.find(item => item.path === filePath);
    if (existingFile) {
      setActiveFilePath(existingFile.path);
      setFileNotice("");
      return;
    }

    const content = await window.studio.readFile(filePath);
    setOpenFiles(previous =>
      previous.some(item => item.path === filePath)
        ? previous
        : [...previous, { path: filePath, code: content, savedCode: content }]
    );
    setActiveFilePath(filePath);
    setFileNotice("");
  }

  async function openFile(entry: Entry) {
    if (entry.directory) {
      await refreshFiles(entry.path);
      return;
    }

    try {
      await openFilePath(entry.path);
    } catch (error) {
      alert(String(error));
    }
  }

  async function saveFile(overwriteExternalUpdate = false) {
    if (!file || activeFile?.deletedOnDisk) return;
    if (
      externalFileUpdate?.path === file &&
      !overwriteExternalUpdate
    ) {
      return;
    }

    try {
      await window.studio.writeFile(file, code);
      updateActiveFile({
        savedCode: code,
        externalFileContent: undefined
      });
      setFileNotice("");
      alert("File saved");
    } catch (error) {
      alert(String(error));
    }
  }

  function reloadExternalFile() {
    if (!externalFileUpdate || externalFileUpdate.path !== file) return;
    updateActiveFile({
      code: externalFileUpdate.content,
      savedCode: externalFileUpdate.content,
      externalFileContent: undefined
    });
    setFileNotice(`Reloaded approved changes to ${file}.`);
  }

  editorActionRequestRef.current = async request => {
    let result: {
      success: boolean;
      message?: string;
      files?: {
        path: string;
        active: boolean;
        dirty: boolean;
        deletedOnDisk: boolean;
      }[];
    };

    try {
      if (request.action === "list") {
        result = {
          success: true,
          files: openFiles.map(item => ({
            path: item.path,
            active: item.path === activeFilePath,
            dirty: item.code !== item.savedCode,
            deletedOnDisk: Boolean(item.deletedOnDisk)
          }))
        };
      } else if (request.action === "open") {
        if (!request.path) throw new Error("A project-relative file path is required.");
        await openFilePath(request.path);
        result = { success: true, message: `Opened ${request.path}.` };
      } else {
        if (!request.path) throw new Error("A project-relative file path is required.");
        const closed = closeFile(request.path);
        result = closed
          ? { success: true, message: `Closed ${request.path}.` }
          : {
              success: false,
              message: `Could not close ${request.path}; it may not be open or its unsaved changes were kept.`
            };
      }
    } catch (error) {
      result = { success: false, message: String(error) };
    }

    try {
      await window.studio.respondToEditorAction(request.requestId, result);
    } catch (error) {
      setClaudeError(String(error));
    }
  };

  async function ensureProjectSelected() {
    if (project) return true;

    const result = await window.studio.selectProject();

    if (!result) return false;

    setProject(result);
    setOpenFiles([]);
    setActiveFilePath("");
    setFileNotice("");
    await refreshFiles(".");
    return true;
  }

  async function startClaude(
    force = false,
    requestedSessionId?: string | null
  ) {
    if (
      claudeStartLockRef.current ||
      (!force && claudeStatus !== "stopped" && claudeStatus !== "error")
    ) return;

    claudeStartLockRef.current = true;
    try {
      setClaudeError("");
      if (claudeStatus === "error") {
        await window.studio.stopClaude();
      }
      setClaudeStatus("starting");

      const hasProject = await ensureProjectSelected();

      if (!hasProject) {
        setClaudeStatus("stopped");
        return;
      }

      const resumeSessionId =
        requestedSessionId === undefined
          ? activeChatSessionId || undefined
          : requestedSessionId || undefined;
      const result = await window.studio.startClaude(resumeSessionId);

      if (result?.sessionId) {
        const selectedProject = project || await window.studio.getProject();
        const existingSession = chatSessions.find(
          session => session.id === result.sessionId
        );
        if (!existingSession) {
          const newSession: ChatSession = {
            id: result.sessionId,
            title: "New chat",
            projectPath: selectedProject,
            updatedAt: Date.now(),
            messages: []
          };
          try {
            await window.studio.saveClaudeChatSession(newSession);
          } catch (error) {
            await window.studio.stopClaude();
            throw error;
          }
          savedMessagesRef.current.set(newSession.id, JSON.stringify([]));
          savedChatAtRef.current.set(newSession.id, 0);
          setChatSessions(previous => [newSession, ...previous]);
        }
        setActiveChatSessionId(result.sessionId);
        setClaudeStatus("ready");
      }
    } catch (error) {
      setClaudeStatus("error");
      setClaudeError(String(error));
    } finally {
      claudeStartLockRef.current = false;
    }
  }

  async function stopClaude() {
    if (claudeStatus === "stopping") return;
    setClaudeStatus("stopping");
    try {
      await window.studio.stopClaude();
      setClaudeStatus("stopped");
      setMessages(previous =>
        previous.map(item => ({ ...item, streaming: false }))
      );
    } catch (error) {
      setClaudeError(String(error));
      setClaudeStatus("error");
    }
  }

  async function interruptClaude() {
    if (
      claudeStatus !== "generating" ||
      claudeInterruptLockRef.current
    ) return false;

    claudeInterruptLockRef.current = true;
    setClaudeStatus("interrupting");
    setClaudeError("");
    try {
      const interrupted = await window.studio.interruptClaude();
      if (!interrupted) {
        throw new Error("Claude is not running and could not be interrupted.");
      }

      setMessages(previous =>
        previous.map(item =>
          item.role === "assistant" && item.streaming
            ? { ...item, streaming: false }
            : item
        )
      );
      setClaudeStatus(current => current === "stopping" ? current : "ready");
      return true;
    } catch (error) {
      setClaudeStatus(current => current === "stopping" ? current : "generating");
      setClaudeError(String(error));
      return false;
    } finally {
      claudeInterruptLockRef.current = false;
    }
  }

  async function startNewClaudeSession() {
    if (
      activeChatSessionId &&
      messages.length > 0 &&
      !window.confirm(
        "Start a new Claude session? The current conversation will remain in Past chats."
      )
    ) return;

    try {
      setClaudeError("");
      if (claudeStatus !== "stopped") {
        setClaudeStatus("stopping");
        await window.studio.stopClaude();
      }
      setMessages([]);
      setCommandRuns([]);
      setToolActivities([]);
      setActiveChatSessionId(null);
      setClaudeStatus("stopped");
      await startClaude(true, null);
    } catch (error) {
      setClaudeStatus("error");
      setClaudeError(String(error));
    }
  }

  async function selectChatSession(session: ChatSession) {
    if (
      session.id === activeChatSessionId &&
      claudeStatus !== "stopped" &&
      claudeStatus !== "error"
    ) return;

    try {
      if (claudeStatus !== "stopped") {
        setClaudeStatus("stopping");
        await window.studio.stopClaude();
      }

      setClaudeError("");
      setActiveChatSessionId(session.id);
      setMessages(session.messages);
      setCommandRuns([]);
      setToolActivities([]);
      await startClaude(true, session.id);
    } catch (error) {
      setClaudeStatus("error");
      setClaudeError(String(error));
    }
  }

  async function deleteChatSession(session: ChatSession) {
    if (!window.confirm(
      `Delete "${session.title}" from FreeCode Studio's chat history? Claude Code's own session transcript on disk will not be deleted.`
    )) return;

    deletedChatSessionIdsRef.current.add(session.id);
    try {
      if (session.id === activeChatSessionId) {
        if (claudeStatus !== "stopped") {
          setClaudeStatus("stopping");
          await window.studio.stopClaude();
        }
        setActiveChatSessionId(null);
        setMessages([]);
        setCommandRuns([]);
        setToolActivities([]);
        setClaudeStatus("stopped");
      }

      await window.studio.deleteClaudeChatSession(
        session.id,
        session.projectPath
      );
      savedMessagesRef.current.delete(session.id);
      savedChatAtRef.current.delete(session.id);
      setChatSessions(previous =>
        previous.filter(item => item.id !== session.id)
      );
    } catch (error) {
      deletedChatSessionIdsRef.current.delete(session.id);
      setClaudeError(`Could not delete chat history: ${String(error)}`);
    }
  }

  async function answerFileApproval(
    request: FileApprovalRequest,
    approved: boolean
  ) {
    try {
      await window.studio.respondToFileApproval(request.requestId, approved);
      setApprovalRequests(previous =>
        previous.filter(item => item.requestId !== request.requestId)
      );
    } catch (error) {
      setClaudeError(String(error));
    }
  }

  function handleCommandEvent(event: CommandRunEvent) {
    const updateRuns = (
      previous: CommandRun[],
      limit: number
    ): CommandRun[] => {
      if (event.type === "started") {
        return [
          ...previous.slice(-(limit - 1)),
          {
            runId: event.runId,
            sessionId: event.sessionId,
            command: event.command || "",
            args: event.args || [],
            cwd: event.cwd || "",
            status: "running",
            output: ""
          }
        ];
      }

      return previous.map(run => {
        if (run.runId !== event.runId) return run;
        if (event.type === "output") {
          return {
            ...run,
            output: (run.output + (event.text || "")).slice(-262144)
          };
        }

        return {
          ...run,
          status: event.cancelled
            ? "cancelled"
            : event.timedOut
            ? "timed out"
            : event.error || event.exitCode !== 0
            ? "failed"
            : "finished",
          exitCode: event.exitCode,
          outputTruncated: event.outputTruncated,
          error: event.error
        };
      });
    };

    setAiCommandRuns(previous => updateRuns(previous, 24));
    if (
      !event.sessionId ||
      event.sessionId === activeChatSessionIdRef.current
    ) {
      setCommandRuns(previous => updateRuns(previous, 8));
    }
  }

  function handleToolActivity(event: ToolActivityEvent) {
    setToolActivities(previous => {
      if (event.status === "running") {
        return [...previous.slice(-19), event];
      }

      return previous.map(activity =>
        activity.id === event.id
          ? { ...activity, ...event }
          : activity
      );
    });
  }

  async function cancelCommand(runId: string) {
    try {
      await window.studio.cancelCommand(runId);
    } catch (error) {
      setClaudeError(String(error));
    }
  }

  async function sendMessage() {
    const message = messageInput.trim();

    if (!message) return;
    if (claudeStatus === "generating") {
      const interrupted = await interruptClaude();
      if (!interrupted) return;
    } else if (claudeStatus !== "ready") {
      return;
    }

    const userMessage: ChatMessage = {
      id: Date.now(),
      role: "user",
      content: message,
    };

    const assistantMessage: ChatMessage = {
      id: Date.now() + 1,
      role: "assistant",
      content: "",
      streaming: true,
    };

    setMessages(previous => [
      ...previous,
      userMessage,
      assistantMessage,
    ]);

    setMessageInput("");
    setClaudeStatus("generating");
    setClaudeError("");

    try {
      await window.studio.sendClaudeMessage(message);
    } catch (error) {
      setClaudeStatus("error");
      setClaudeError(String(error));

      setMessages(previous =>
        previous.map(item =>
          item.id === assistantMessage.id
            ? { ...item, streaming: false }
            : item
        )
      );
    }
  }

  async function startShell() {
    try {
      await window.studio.startShell();
      setShellRunning(true);
      setDeveloperTerminalTab("shell");
    } catch (error) {
      alert(String(error));
    }
  }

  function showAiCommandsInDeveloperTerminal() {
    setDeveloperTerminalTab("ai");
    setTerminalVisible(true);
  }

  async function openAgentTerminal() {
    setChatMode("terminal");

    if (agentRunning) return;

    try {
      const hasProject = await ensureProjectSelected();
if (!hasProject) return;

await window.studio.startAgent();
      setAgentRunning(true);
    } catch (error) {
      setClaudeError(String(error));
    }
  }

  function handleClaudeEvent(incoming: ClaudeEvent) {
    const raw = incoming as Record<string, any>;

    // The main process may send either the parsed CLI event directly
    // or wrap it inside an "event" property.
    const payload =
      raw.event && typeof raw.event === "object"
        ? raw.event as Record<string, any>
        : raw;

    const eventType = String(payload.type || raw.type || "");

    if (eventType === "system" && payload.subtype === "init") {
      setClaudeStatus(current =>
        current === "generating" ||
        current === "interrupting" ||
        current === "stopping"
          ? current
          : "ready"
      );
      setClaudeError("");
      return;
    }

    if (eventType === "stream_event") {
      const streamEvent = payload.event as Record<string, any> | undefined;

      if (!streamEvent) return;

      if (
        streamEvent.type === "content_block_delta" &&
        streamEvent.delta?.type === "text_delta"
      ) {
        const textDelta = String(streamEvent.delta.text || "");

        setMessages(previous => {
          const updated = [...previous];
          const lastIndex = updated.length - 1;
          const lastMessage = updated[lastIndex];

          if (lastMessage?.role === "assistant" && lastMessage.streaming) {
            updated[lastIndex] = {
              ...lastMessage,
              content: lastMessage.content + textDelta,
            };
          } else {
            updated.push({
              id: Date.now(),
              role: "assistant",
              content: textDelta,
              streaming: true,
            });
          }

          return updated;
        });
      }

      return;
    }

    if (eventType === "result") {
      const resultText = typeof payload.result === "string"
        ? payload.result
        : "";

      setMessages(previous => {
        const updated = [...previous];
        const lastIndex = updated.length - 1;
        const lastMessage = updated[lastIndex];

        if (lastMessage?.role === "assistant" && lastMessage.streaming) {
          updated[lastIndex] = {
            ...lastMessage,
            content: lastMessage.content || resultText,
            streaming: false,
          };
        }

        return updated;
      });

      setClaudeStatus(current => current === "stopping" ? current : "ready");
      return;
    }

    if (eventType === "error") {
      setClaudeError(
        String(payload.message || raw.message || "Claude encountered an error.")
      );
      setClaudeStatus(current => current === "stopping" ? current : "error");
      return;
    }

    if (eventType === "exit") {
      setClaudeStatus("stopped");
      setMessages(previous =>
        previous.map(item => ({ ...item, streaming: false }))
      );
    }
  }

  useEffect(() => {
    window.studio.getProject().then(setProject);

    const unsubscribeAgent = window.studio.onAgentExit(() => {
      setAgentRunning(false);
    });

    const unsubscribeClaude = window.studio.onClaudeEvent(event => {
      handleClaudeEvent(event as ClaudeEvent);
    });
    const unsubscribeApprovals = window.studio.onFileApprovalRequest(request => {
      setApprovalRequests(previous =>
        previous.some(item => item.requestId === request.requestId)
          ? previous
          : [...previous, request]
      );
    });
    const unsubscribeApprovalCancelled = window.studio.onFileApprovalCancelled(
      request => {
        setApprovalRequests(previous =>
          previous.filter(item => item.requestId !== request.requestId)
        );
      }
    );
    const unsubscribeFileOperation = window.studio.onFileOperationApplied(
      operation => fileOperationAppliedRef.current(operation)
    );
    const unsubscribeEditorAction = window.studio.onEditorActionRequest(
      request => {
        void editorActionRequestRef.current(request);
      }
    );
    const unsubscribeCommand = window.studio.onCommandEvent(event => {
      handleCommandEvent(event);
    });
    const unsubscribeToolActivity = window.studio.onToolActivityEvent(event => {
      handleToolActivity(event);
    });

    return () => {
      unsubscribeAgent();
      unsubscribeClaude();
      unsubscribeApprovals();
      unsubscribeApprovalCancelled();
      unsubscribeFileOperation();
      unsubscribeEditorAction();
      unsubscribeCommand();
      unsubscribeToolActivity();
    };
  }, []);

  useEffect(() => {
    if (!project) {
      setChatSessions([]);
      setActiveChatSessionId(null);
      setMessages([]);
      return;
    }

    let cancelled = false;
    setChatSessions([]);
    setActiveChatSessionId(null);
    setMessages([]);

    async function loadProjectChats() {
      let savedSessions = await window.studio.getClaudeChatSessions(project);
      const savedIds = new Set(savedSessions.map(session => session.id));
      const legacySessions = loadLegacyChatSessions().filter(
        session =>
          session.projectPath === project &&
          !savedIds.has(session.id)
      );

      for (const session of legacySessions) {
        await window.studio.saveClaudeChatSession(session);
      }

      if (legacySessions.length > 0) {
        savedSessions = await window.studio.getClaudeChatSessions(project);
        try {
          const remainingLegacySessions = loadLegacyChatSessions().filter(
            session => session.projectPath !== project
          );
          if (remainingLegacySessions.length > 0) {
            localStorage.setItem(
              LEGACY_CHAT_SESSIONS_STORAGE_KEY,
              JSON.stringify(remainingLegacySessions)
            );
          } else {
            localStorage.removeItem(LEGACY_CHAT_SESSIONS_STORAGE_KEY);
          }
        } catch (error) {
          setClaudeError(
            `Chats were migrated, but old browser history could not be cleared: ${String(error)}`
          );
        }
      }

      if (cancelled) return;
      const restoredSessions = savedSessions.map(session => {
        const messages = session.messages.map(message => ({
          ...message,
          streaming: false
        }));
        const wasStreaming = session.messages.some(message => message.streaming);
        const restoredSession = { ...session, messages };
        savedMessagesRef.current.set(session.id, JSON.stringify(messages));
        savedChatAtRef.current.set(session.id, Date.now());
        if (wasStreaming) {
          void window.studio.saveClaudeChatSession(restoredSession).catch(error => {
            setClaudeError(`Could not restore chat history: ${String(error)}`);
          });
        }
        return restoredSession;
      });
      restoredSessions.sort((left, right) => right.updatedAt - left.updatedAt);
      const mostRecent = restoredSessions[0];
      setChatSessions(restoredSessions);
      setActiveChatSessionId(mostRecent?.id || null);
      setMessages(mostRecent?.messages || []);
    }

    void loadProjectChats().catch(error => {
      if (!cancelled) {
        setClaudeError(`Could not load chat history: ${String(error)}`);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [project]);

  useEffect(() => {
    chatSessionsRef.current = chatSessions;
  }, [chatSessions]);

  useEffect(() => {
    activeChatSessionIdRef.current = activeChatSessionId;
  }, [activeChatSessionId]);

  useEffect(() => {
    if (
      !activeChatSessionId ||
      deletedChatSessionIdsRef.current.has(activeChatSessionId)
    ) return;

    const messageSnapshot = JSON.stringify(messages);
    if (savedMessagesRef.current.get(activeChatSessionId) === messageSnapshot) {
      return;
    }

    const lastSavedAt = savedChatAtRef.current.get(activeChatSessionId) || 0;
    const delay = Math.max(0, 750 - (Date.now() - lastSavedAt));
    const timeout = window.setTimeout(() => {
      if (deletedChatSessionIdsRef.current.has(activeChatSessionId)) return;
      const existing = chatSessionsRef.current.find(
        session => session.id === activeChatSessionId
      );
      if (!existing) return;

      const firstUserMessage = messages.find(message => message.role === "user");
      const title = existing.title === "New chat" && firstUserMessage
        ? firstUserMessage.content.trim().slice(0, 48) || "New chat"
        : existing.title;
      const updatedSession = {
        ...existing,
        title,
        updatedAt: Date.now(),
        messages
      };

      setChatSessions(previous => previous.map(session =>
        session.id === activeChatSessionId ? updatedSession : session
      ));
      savedChatAtRef.current.set(activeChatSessionId, updatedSession.updatedAt);
      void window.studio.saveClaudeChatSession(updatedSession).then(() => {
        savedMessagesRef.current.set(activeChatSessionId, messageSnapshot);
      }).catch(error => {
        setClaudeError(`Could not save chat history: ${String(error)}`);
      });
    }, delay);

    return () => window.clearTimeout(timeout);
  }, [messages, activeChatSessionId]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, commandRuns, toolActivities]);

  function handleComposerKeyDown(
    event: React.KeyboardEvent<HTMLTextAreaElement>
  ) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendMessage();
    }
  }

  const statusLabel = {
    stopped: "Not connected",
    starting: "Connecting to Claude...",
    ready: "Ready",
    generating: "Claude is responding...",
    interrupting: "Stopping current response...",
    stopping: "Ending Claude session...",
    error: "Connection error",
  }[claudeStatus];
  const chatAvailable =
    claudeStatus === "ready" ||
    claudeStatus === "generating" ||
    claudeStatus === "interrupting";

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <Bot size={19} />
          <strong>FreeCode Studio</strong>
        </div>

        <div className="project-name">
          {project ? project.split("/").pop() : "No project selected"}
        </div>

        <button onClick={selectProject}>
          <FolderOpen size={16} /> Open Project
        </button>
      </header>

      <main className="workspace">
        <aside className="sidebar">
          <h4>EXPLORER</h4>

          <button className="side-button" onClick={selectProject}>
            <FolderOpen size={15} /> Open folder
          </button>

          {directory !== "." && (
            <button
              className="side-button"
              onClick={() =>
                refreshFiles(
                  directory.split("/").slice(0, -1).join("/") || "."
                )
              }
            >
              <ChevronLeft size={14} /> Back
            </button>
          )}

          <div className="file-list">
            {entries.map(entry => (
              <button
                key={entry.path}
                className={
                  "file-entry " +
                  (file === entry.path ? "selected" : "")
                }
                onClick={() => openFile(entry)}
              >
                {entry.directory ? (
                  <Folder size={15} />
                ) : (
                  <FileCode size={15} />
                )}
                <span>{entry.name}</span>
              </button>
            ))}
          </div>
        </aside>

        <section className="editor-section">
          <div className="editor-toolbar">
            <span title={fileNotice || file}>
              {fileNotice || file || "Select a file to edit"}
            </span>

            <button
              disabled={
                !file ||
                activeFile?.deletedOnDisk ||
                externalFileUpdate?.path === file
              }
              onClick={() => saveFile()}
            >
              <Save size={15} /> Save
            </button>
          </div>

          {openFiles.length > 0 && (
            <div className="editor-tabs" role="tablist" aria-label="Open files">
              {openFiles.map(tab => {
                const name = tab.path.split("/").pop() || tab.path;
                const active = tab.path === file;
                const dirty = tab.code !== tab.savedCode;
                return (
                  <div
                    className={"editor-tab " + (active ? "active" : "")}
                    key={tab.path}
                  >
                    <button
                      className="editor-tab-select"
                      role="tab"
                      aria-selected={active}
                      title={tab.path}
                      onClick={() => {
                        setActiveFilePath(tab.path);
                        setFileNotice("");
                      }}
                    >
                      <span>{name}</span>
                      {dirty && <span className="editor-tab-dirty" aria-label="Unsaved changes" />}
                    </button>
                    <button
                      className="editor-tab-close"
                      title={`Close ${name}`}
                      aria-label={`Close ${name}`}
                      onClick={() => closeFile(tab.path)}
                    >
                      <X size={13} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {activeFile?.deletedOnDisk ? (
            <div className="editor-conflict deleted-file-notice" role="alert">
              This file was deleted from disk. Its unsaved editor text is preserved, but saving is disabled.
            </div>
          ) : externalFileUpdate?.path === file ? (
            <div className="editor-conflict" role="alert">
              <span>
                Claude updated this file while you had unsaved editor changes.
              </span>
              <div>
                <button onClick={reloadExternalFile}>Reload approved version</button>
                <button onClick={() => saveFile(true)}>Overwrite disk</button>
              </div>
            </div>
          ) : null}

          <div className="editor">
            <Editor
              path={file || undefined}
              theme="vs-dark"
              value={code}
              onChange={value => updateActiveFile({ code: value || "" })}
              language={getEditorLanguage(file)}
              options={{
                fontSize: 13,
                minimap: { enabled: false },
                automaticLayout: true,
                padding: { top: 15 },
                readOnly: !file || activeFile?.deletedOnDisk,
              }}
            />
          </div>

          <div className="bottom-terminal">
            <div className="panel-header">
              <span>
                <TerminalIcon size={15} /> Developer Terminal
              </span>

              <div className="developer-terminal-controls">
                <div className="developer-terminal-tabs" role="tablist">
                  <button
                    className={developerTerminalTab === "shell" ? "active" : ""}
                    onClick={() => setDeveloperTerminalTab("shell")}
                    role="tab"
                    aria-selected={developerTerminalTab === "shell"}
                  >
                    Shell
                  </button>
                  <button
                    className={developerTerminalTab === "ai" ? "active" : ""}
                    onClick={() => setDeveloperTerminalTab("ai")}
                    role="tab"
                    aria-selected={developerTerminalTab === "ai"}
                  >
                    AI Commands
                    {aiCommandRuns.some(run => run.status === "running") && (
                      <Loader2 className="spin" size={11} />
                    )}
                  </button>
                </div>

                {developerTerminalTab === "shell" && (
                  <>
                    <button onClick={startShell} disabled={shellRunning}>
                      <Play size={14} /> Start
                    </button>

                    <button
                      onClick={() => {
                        window.studio.stopShell();
                        setShellRunning(false);
                      }}
                      disabled={!shellRunning}
                      title="Stop developer shell"
                    >
                      <Square size={13} />
                    </button>
                  </>
                )}

                <button
                  onClick={() => setTerminalVisible(!terminalVisible)}
                >
                  {terminalVisible ? "Hide" : "Show"}
                </button>
              </div>
            </div>

            {terminalVisible && (
              <div className="developer-terminal-content">
                <div
                  className={
                    "developer-terminal-pane " +
                    (developerTerminalTab === "shell" ? "active" : "")
                  }
                  aria-hidden={developerTerminalTab !== "shell"}
                >
                  {shellRunning ? (
                    <div className="shell-terminal">
                      <TerminalView type="shell" />
                    </div>
                  ) : (
                    <div className="developer-terminal-empty">
                      Start the developer shell to run commands interactively.
                    </div>
                  )}
                </div>
                <div
                  className={
                    "developer-terminal-pane " +
                    (developerTerminalTab === "ai" ? "active" : "")
                  }
                  aria-hidden={developerTerminalTab !== "ai"}
                >
                  <AgentCommandTerminal runs={aiCommandRuns} />
                </div>
              </div>
            )}
          </div>
        </section>

        <aside className="agent-panel">
          <div className="agent-heading">
            <div className="agent-title">
              <Bot size={17} />
              <strong>Claude Code</strong>
            </div>

            <div className="agent-controls">
              {claudeStatus === "stopped" ||
              claudeStatus === "error" ? (
                <button
                  onClick={() => void startClaude()}
                  title="Connect to Claude"
                  aria-label="Connect to Claude"
                >
                  <Play size={14} />
                </button>
              ) : (
                <>
                  {(claudeStatus === "ready" ||
                    claudeStatus === "generating") && (
                    <button
                      onClick={startNewClaudeSession}
                      title="Start a new Claude session"
                      aria-label="Start a new Claude session"
                    >
                      <Plus size={14} />
                    </button>
                  )}
                  <button
                    onClick={stopClaude}
                    title="End Claude session"
                    aria-label="End Claude session"
                    disabled={
                      claudeStatus === "starting" ||
                      claudeStatus === "stopping"
                    }
                  >
                    <Square size={13} />
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="agent-tabs">
            <button
              className={chatMode === "chat" ? "agent-tab active" : "agent-tab"}
              onClick={() => setChatMode("chat")}
            >
              <MessageSquare size={14} /> Chat
            </button>

            <button
              className={
                chatMode === "terminal"
                  ? "agent-tab active"
                  : "agent-tab"
              }
              onClick={openAgentTerminal}
            >
              <TerminalIcon size={14} /> Terminal
            </button>
          </div>

          {chatMode === "chat" ? (
            <>
              <div className="claude-status" aria-live="polite">
                <span
                  className={
                    "dot " +
                    (claudeStatus === "ready" ||
                    claudeStatus === "generating" ||
                    claudeStatus === "interrupting"
                      ? "active"
                      : claudeStatus === "error"
                      ? "error"
                      : "")
                  }
                />
                {statusLabel}
                {(claudeStatus === "starting" ||
                  claudeStatus === "generating" ||
                  claudeStatus === "interrupting" ||
                  claudeStatus === "stopping") && (
                  <Loader2 className="spin" size={13} />
                )}
              </div>

              <div className="chat-layout">
                <aside className="chat-history-sidebar">
                  <div className="chat-history-heading">
                    <span><History size={13} /> Past chats</span>
                    <button
                      onClick={() => void startNewClaudeSession()}
                      title="Start a new chat"
                      aria-label="Start a new chat"
                      disabled={
                        claudeStatus === "starting" ||
                        claudeStatus === "stopping"
                      }
                    >
                      <Plus size={14} />
                    </button>
                  </div>
                  <div className="chat-history-list">
                    {chatSessions
                      .filter(session => session.projectPath === project)
                      .sort((left, right) => right.updatedAt - left.updatedAt)
                      .map(session => (
                        <div className="chat-history-entry" key={session.id}>
                          <button
                            className={
                              session.id === activeChatSessionId
                                ? "chat-history-item active"
                                : "chat-history-item"
                            }
                            onClick={() => void selectChatSession(session)}
                            title={session.title}
                            disabled={
                              claudeStatus === "starting" ||
                              claudeStatus === "stopping"
                            }
                          >
                            <span>{session.title}</span>
                            <small>
                              {new Date(session.updatedAt).toLocaleDateString()}
                            </small>
                          </button>
                          <button
                            className="delete-chat-button"
                            onClick={() => void deleteChatSession(session)}
                            title={`Delete ${session.title}`}
                            aria-label={`Delete ${session.title}`}
                            disabled={
                              claudeStatus === "starting" ||
                              claudeStatus === "stopping"
                            }
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      ))}
                    {chatSessions.every(session => session.projectPath !== project) && (
                      <div className="chat-history-empty">No past chats yet.</div>
                    )}
                  </div>
                </aside>

                <div className="chat-main">
              <div className="chat-messages">
                {messages.length === 0 ? (
                  <div className="chat-empty">
                    <div className="chat-empty-icon">
                      <Bot size={27} />
                    </div>
                    <h3>Let's build something.</h3>
                    <p>
                      Ask Claude to explain code, debug errors, or help
                      you work on your project.
                    </p>

                    {claudeStatus === "stopped" && (
                      <button onClick={() => void startClaude()}>
                        <Play size={14} /> Connect to Claude
                      </button>
                    )}
                  </div>
                ) : (
                  messages.map(message => (
                    <div
                      key={message.id}
                      className={`chat-message ${message.role}`}
                    >
                      <div className="message-avatar">
                        {message.role === "assistant" ? (
                          <Bot size={15} />
                        ) : (
                          <span>You</span>
                        )}
                      </div>

                      <div className="message-content">
                        <div className="message-author">
                          {message.role === "assistant" ? "Claude" : "You"}
                        </div>

                        {message.content ? (
                          <div className="markdown-content">
                            <ReactMarkdown
                              remarkPlugins={[remarkGfm]}
                              components={{
                                a: ({ href, children, ...props }) => (
                                  <a
                                    {...props}
                                    href={href}
                                    target={href ? "_blank" : undefined}
                                    rel="noopener noreferrer"
                                    title="Open link in your browser"
                                    onClick={event => {
                                      event.preventDefault();
                                      if (!href) return;
                                      void window.studio
                                        .openExternalLink(href)
                                        .catch(error => {
                                          setClaudeError(
                                            `Could not open link: ${String(error)}`
                                          );
                                        });
                                    }}
                                  >
                                    {children}
                                  </a>
                                )
                              }}
                            >
                              {message.content}
                            </ReactMarkdown>
                          </div>
                        ) : message.streaming ? (
                          <div className="typing-indicator">
                            <span />
                            <span />
                            <span />
                          </div>
                        ) : null}

                        {message.streaming && message.content && (
                          <span className="streaming-cursor" />
                        )}
                      </div>
                    </div>
                  ))
                )}

                {toolActivities.length > 0 && (
                  <section className="tool-activity-feed" aria-live="polite">
                    <div className="tool-activity-title">Agent activity</div>
                    {toolActivities.map(activity => (
                      <div
                        className={`tool-activity-row ${activity.status}`}
                        key={activity.id}
                      >
                        <span className="tool-activity-icon">
                          {activity.status === "running" ? (
                            <Loader2 className="spin" size={13} />
                          ) : activity.status === "succeeded" ? (
                            <Check size={13} />
                          ) : (
                            <AlertCircle size={13} />
                          )}
                        </span>
                        <div className="tool-activity-description">
                          <strong>{activity.tool}</strong>
                          <span>{activity.summary}</span>
                        </div>
                        <span className="tool-activity-status">
                          {activity.status}
                          {activity.durationMs !== undefined &&
                            ` · ${activity.durationMs < 1000
                              ? `${activity.durationMs} ms`
                              : `${(activity.durationMs / 1000).toFixed(1)} s`}`}
                        </span>
                      </div>
                    ))}
                  </section>
                )}

                {commandRuns.map(run => (
                  <section className="command-run" key={run.runId}>
                    <div className="command-run-heading">
                      <span>
                        <TerminalIcon size={14} />
                        {run.status === "running" ? "Command running" : `Command ${run.status}`}
                      </span>
                      <div className="command-run-actions">
                        <button
                          onClick={showAiCommandsInDeveloperTerminal}
                          title="Show AI command output in Developer Terminal"
                        >
                          <TerminalIcon size={12} /> View in Terminal
                        </button>
                        {run.status === "running" && (
                          <button
                            onClick={() => cancelCommand(run.runId)}
                            title="Stop command"
                          >
                            <Square size={12} /> Stop
                          </button>
                        )}
                      </div>
                    </div>
                    <code className="command-run-command">
                      {run.command} {run.args.map(argument => JSON.stringify(argument)).join(" ")}
                    </code>
                    <div className="command-run-cwd">{run.cwd}</div>
                    <pre>{run.output || (run.status === "running" ? "Waiting for output..." : "No output.")}</pre>
                    {(run.exitCode !== undefined || run.error || run.outputTruncated) && (
                      <div className="command-run-result">
                        {run.exitCode !== undefined && `Exit code: ${run.exitCode ?? "unavailable"}`}
                        {run.error && ` · ${run.error}`}
                        {run.outputTruncated && " · Output limit reached"}
                      </div>
                    )}
                  </section>
                ))}

                <div ref={chatEndRef} />
              </div>

              {claudeError && (
                <div className="claude-error">
                  <AlertCircle size={14} />
                  <span>{claudeError}</span>
                </div>
              )}

              <div className="chat-composer">
                <textarea
                  ref={messageInputRef}
                  value={messageInput}
                  onChange={event => setMessageInput(event.target.value)}
                  onKeyDown={handleComposerKeyDown}
                  placeholder={
                    chatAvailable
                      ? claudeStatus === "generating"
                        ? "Type a new request to interrupt and send..."
                        : "Message Claude..."
                      : "Connect to Claude to start chatting..."
                  }
                  disabled={!chatAvailable}
                  rows={3}
                />

                <div className="composer-footer">
                  <span>
                    {claudeStatus === "generating"
                      ? "Send to interrupt and start a new request"
                      : "Enter to send · Shift + Enter for new line"}
                  </span>

                  {claudeStatus === "generating" && (
                    <>
                      <span className="response-running-indicator" aria-live="polite">
                        <Loader2 className="spin" size={12} />
                        Working
                      </span>
                      <button
                        className="stop-response-button"
                        onClick={() => void interruptClaude()}
                        title="Stop Claude's current response"
                        aria-label="Stop Claude's current response"
                      >
                        <Square size={12} /> Stop
                      </button>
                    </>
                  )}

                  <button
                    className="send-button"
                    onClick={sendMessage}
                    disabled={
                      !messageInput.trim() ||
                      (claudeStatus !== "ready" &&
                        claudeStatus !== "generating")
                    }
                    title={
                      claudeStatus === "generating"
                        ? "Stop the current response and send this message"
                        : "Send message"
                    }
                    aria-label={
                      claudeStatus === "generating"
                        ? "Stop the current response and send this message"
                        : "Send message"
                    }
                  >
                    {claudeStatus === "interrupting" ? (
                      <Loader2 className="spin" size={15} />
                    ) : (
                      <Send size={15} />
                    )}
                  </button>
                </div>
              </div>
                </div>
              </div>
            </>
          ) : (
            <div className="agent-terminal-view">
              <div className="terminal-fallback-header">
                <span>
                  <TerminalIcon size={14} /> Original Claude Terminal
                </span>

                <button
                  onClick={async () => {
                    await window.studio.stopAgent();
                    setAgentRunning(false);
                  }}
                  disabled={!agentRunning}
                  title="Stop terminal"
                >
                  <Square size={13} />
                </button>
              </div>

              {agentRunning ? (
                <TerminalView type="agent" />
              ) : (
                <div className="terminal-empty">
                  <TerminalIcon size={25} />
                  <p>Original Claude terminal is stopped.</p>
                  <button onClick={openAgentTerminal}>
                    <Play size={14} /> Start terminal
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="agent-footer">
            FreeLLMAPI · 127.0.0.1:31415
          </div>
        </aside>
      </main>

      <footer className="statusbar">
        <span>FreeCode Studio</span>
        <span>macOS ARM64</span>
        <span>{project ? "Workspace ready" : "No workspace"}</span>
      </footer>

      {approvalRequests.length > 0 && (
        <div className="approval-backdrop">
          <section
            className="approval-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="approval-title"
          >
            <div className="approval-heading">
              <div>
                <h2 id="approval-title">
                  {approvalRequests[0].operation === "delete"
                    ? "Delete this file?"
                    : approvalRequests[0].operation === "command"
                    ? "Run this command?"
                    : `Approve file ${approvalRequests[0].operation}?`}
                </h2>
                <p>
                  {approvalRequests[0].operation === "delete"
                    ? "This permanently removes the file from the selected project."
                    : approvalRequests[0].operation === "command"
                    ? "Review the exact program and arguments before allowing execution."
                    : "Claude is requesting a change in the selected project."}
                </p>
              </div>
              <span className="approval-count">
                {approvalRequests.length} pending
              </span>
            </div>

            {approvalRequests[0].path && (
              <div className="approval-path">{approvalRequests[0].path}</div>
            )}

            {approvalRequests[0].operation === "command" && (
              <div className="command-approval">
                <div className="command-approval-label">Program and arguments</div>
                <pre>
                  {approvalRequests[0].command}{" "}
                  {(approvalRequests[0].args || [])
                    .map(argument => JSON.stringify(argument))
                    .join(" ")}
                </pre>
                <div className="command-approval-details">
                  <div><strong>Working directory:</strong> {approvalRequests[0].cwd}</div>
                  <div>
                    <strong>Maximum run time:</strong>{" "}
                    {Math.round((approvalRequests[0].timeoutMs || 120000) / 1000)} seconds
                  </div>
                </div>
                <p className="command-approval-warning">
                  The IDE does not invoke a shell and removes environment secrets,
                  but this program may still access files outside the project or use
                  the network. Every command requires your approval.
                </p>
              </div>
            )}

            {(approvalRequests[0].operation === "edit" ||
              approvalRequests[0].operation === "delete") &&
              openFiles.some(
                item =>
                  item.path === approvalRequests[0].path &&
                  item.code !== item.savedCode
              ) && (
                <p className="approval-warning">
                  {approvalRequests[0].operation === "delete"
                    ? "This file has unsaved editor changes. They will remain in the editor, but the file on disk will be deleted."
                    : "This file has unsaved editor changes. They will remain in the editor and are not included in this approved disk change."}
                </p>
              )}

            {approvalRequests[0].operation !== "command" && (
              <div
                className={
                  "approval-content " +
                  (approvalRequests[0].operation === "edit" ? "has-diff" : "")
                }
              >
                {approvalRequests[0].operation === "edit" ? (
                  <div className="approval-diff">
                    <DiffEditor
                      height="100%"
                      theme="vs-dark"
                      original={approvalRequests[0].currentContent || ""}
                      modified={approvalRequests[0].proposedContent || ""}
                      language={getEditorLanguage(approvalRequests[0].path || "")}
                      options={{
                        readOnly: true,
                        originalEditable: false,
                        renderSideBySide: true,
                        minimap: { enabled: false },
                        automaticLayout: true,
                        scrollBeyondLastLine: false,
                        fontSize: 12,
                        wordWrap: "on",
                        renderOverviewRuler: false
                      }}
                    />
                  </div>
                ) : (
                  approvalRequests[0].operation === "delete" && (
                  <div className="approval-pane">
                    <h3>
                      File content to be deleted
                    </h3>
                    <pre>{approvalRequests[0].currentContent}</pre>
                  </div>
                  )
                )}
                {approvalRequests[0].operation === "create" && (
                  <div className="approval-pane">
                    <h3>
                      Proposed content
                    </h3>
                    <pre>{approvalRequests[0].proposedContent}</pre>
                  </div>
                )}
              </div>
            )}

            <div className="approval-actions">
              <button
                className="approval-reject"
                onClick={() => answerFileApproval(approvalRequests[0], false)}
              >
                Reject
              </button>
              <button
                className={
                  approvalRequests[0].operation === "delete"
                    ? "approval-accept approval-delete"
                    : approvalRequests[0].operation === "command"
                    ? "approval-accept approval-run-command"
                    : "approval-accept"
                }
                onClick={() => answerFileApproval(approvalRequests[0], true)}
              >
                {approvalRequests[0].operation === "delete"
                  ? "Delete file"
                  : approvalRequests[0].operation === "command"
                  ? "Run command"
                  : "Approve and apply"}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
