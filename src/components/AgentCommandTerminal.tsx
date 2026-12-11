import { useEffect, useRef } from "react";
import { CircleCheck, CircleX, Loader2, Terminal } from "lucide-react";

export type AgentCommandRun = {
  runId: string;
  sessionId?: string | null;
  command: string;
  args: string[];
  cwd: string;
  status: "running" | "finished" | "cancelled" | "timed out" | "failed";
  output: string;
  exitCode?: number | null;
  outputTruncated?: boolean;
  error?: string;
};

type Props = {
  runs: AgentCommandRun[];
};

export default function AgentCommandTerminal({ runs }: Props) {
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [runs]);

  return (
    <div className="agent-command-terminal" role="log" aria-live="polite">
      {runs.length === 0 ? (
        <div className="agent-command-empty">
          Claude's approved project commands will appear here.
        </div>
      ) : (
        runs.map(run => (
          <section className="agent-command-entry" key={run.runId}>
            <header>
              <span className="agent-command-title">
                <Terminal size={13} />
                <code>
                  {run.command}{" "}
                  {run.args.map(argument => JSON.stringify(argument)).join(" ")}
                </code>
              </span>
              <span className={`agent-command-status ${run.status}`}>
                {run.status === "running" ? (
                  <Loader2 className="spin" size={12} />
                ) : run.status === "finished" ? (
                  <CircleCheck size={12} />
                ) : (
                  <CircleX size={12} />
                )}
                {run.status}
              </span>
            </header>
            <div className="agent-command-cwd">{run.cwd}</div>
            <pre>{run.output || (run.status === "running" ? "Waiting for output..." : "No output.")}</pre>
            {(run.exitCode !== undefined || run.error || run.outputTruncated) && (
              <footer>
                {run.exitCode !== undefined && `Exit code: ${run.exitCode ?? "unavailable"}`}
                {run.error && ` · ${run.error}`}
                {run.outputTruncated && " · Output limit reached"}
              </footer>
            )}
          </section>
        ))
      )}
      <div ref={endRef} />
    </div>
  );
}
