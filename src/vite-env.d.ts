
interface Window {
  studio: {
    startClaude(sessionId?: string): Promise<{ sessionId: string }>;

    sendClaudeMessage(message: string): Promise<boolean>;

    stopClaude(): Promise<boolean>;

    interruptClaude(): Promise<boolean>;

    getClaudeChatSessions(projectPath: string): Promise<{
      id: string;
      title: string;
      projectPath: string;
      updatedAt: number;
      messages: {
        id: number;
        role: "user" | "assistant";
        content: string;
        streaming?: boolean;
      }[];
    }[]>;
    saveClaudeChatSession(session: {
      id: string;
      title: string;
      projectPath: string;
      updatedAt: number;
      messages: {
        id: number;
        role: "user" | "assistant";
        content: string;
        streaming?: boolean;
      }[];
    }): Promise<boolean>;
    deleteClaudeChatSession(
      sessionId: string,
      projectPath: string
    ): Promise<boolean>;

    openExternalLink(href: string): Promise<boolean>;

    respondToFileApproval(requestId: string, approved: boolean): Promise<boolean>;
onFileApprovalRequest(
  callback: (request: {
    requestId: string;
    operation: "create" | "edit" | "delete" | "command";
    path?: string;
    currentContent?: string;
    proposedContent?: string;
    command?: string;
    args?: string[];
    cwd?: string;
    timeoutMs?: number;
  }) => void
): () => void;
onFileApprovalCancelled(callback: (request: { requestId: string }) => void): () => void;
onFileOperationApplied(
  callback: (operation: {
    operation: "create" | "edit" | "delete";
    path: string;
  }) => void
): () => void;
respondToEditorAction(
  requestId: string,
  result: {
    success: boolean;
    message?: string;
    files?: {
      path: string;
      active: boolean;
      dirty: boolean;
      deletedOnDisk: boolean;
    }[];
  }
): Promise<boolean>;
onEditorActionRequest(
  callback: (request: {
    requestId: string;
    action: "list" | "open" | "close";
    path?: string;
  }) => void
): () => void;
cancelCommand(runId: string): Promise<boolean>;
onCommandEvent(
  callback: (event: {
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
  }) => void
): () => void;
onToolActivityEvent(
  callback: (event: {
    id: string;
    tool: string;
    summary: string;
    status: "running" | "succeeded" | "failed" | "rejected";
    startedAt: number;
    durationMs?: number;
  }) => void
): () => void;

onClaudeEvent(
  callback: (event: {
    type: string;
    message?: string;
    sessionId?: string;
    code?: number | null;
    signal?: string | null;
    event?: unknown;
    text?: string;
  }) => void
): () => void;

    selectProject(): Promise<string | null>;
    getProject(): Promise<string>;
    listFiles(path: string): Promise<
      { name: string; path: string; directory: boolean }[]
    >;
    readFile(path: string): Promise<string>;
    writeFile(path: string, content: string): Promise<boolean>;

    startAgent(): Promise<boolean>;
    stopAgent(): Promise<boolean>;
    sendAgentInput(data: string): void;
    resizeAgent(size: { cols: number; rows: number }): void;
    onAgentData(callback: (data: string) => void): () => void;
    onAgentExit(callback: (event: unknown) => void): () => void;

    startShell(): Promise<boolean>;
    stopShell(): Promise<boolean>;
    sendShellInput(data: string): void;
    resizeShell(size: { cols: number; rows: number }): void;
    onShellData(callback: (data: string) => void): () => void;
  };
}
