export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  ts: string;
  level: LogLevel;
  component: string;
  msg: string;
  [key: string]: unknown;
}

export type Logger = (entry: LogEntry) => void;

export function defaultLogger(entry: LogEntry): void {
  const line = JSON.stringify(entry);
  if (entry.level === "error") console.error(line);
  else if (entry.level === "warn") console.warn(line);
  else console.log(line);
}

export function makeLogger(component: string, sink: Logger = defaultLogger) {
  const write =
    (level: LogLevel) =>
    (msg: string, fields: Record<string, unknown> = {}): void => {
      sink({ ts: new Date().toISOString(), level, component, msg, ...fields });
    };
  return {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
  };
}

export type ScopedLogger = ReturnType<typeof makeLogger>;
