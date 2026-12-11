
import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

type Props = {
  type: "agent" | "shell";
};

export default function TerminalView({ type }: Props) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!host.current) return;

    const terminal = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily: "Menlo, monospace",
      theme: {
        background: "#101116",
        foreground: "#e4e4e7",
        cursor: "#a78bfa"
      }
    });

    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host.current);

    const resize = () => {
      fit.fit();

      const size = {
        cols: terminal.cols,
        rows: terminal.rows
      };

      if (type === "agent") {
        window.studio.resizeAgent(size);
      } else {
        window.studio.resizeShell(size);
      }
    };

    const sendInput = (data: string) => {
      if (type === "agent") {
        window.studio.sendAgentInput(data);
      } else {
        window.studio.sendShellInput(data);
      }
    };

    const unsubscribe =
      type === "agent"
        ? window.studio.onAgentData(data => terminal.write(data))
        : window.studio.onShellData(data => terminal.write(data));

    const inputSubscription = terminal.onData(sendInput);
    const observer = new ResizeObserver(resize);

    observer.observe(host.current);
    requestAnimationFrame(resize);

    return () => {
      observer.disconnect();
      unsubscribe();
      inputSubscription.dispose();
      terminal.dispose();
    };
  }, [type]);

  return <div ref={host} className="terminal-host" />;
}
