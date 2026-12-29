/** The longest delay that a timer takes, in milliseconds. A longer one would fire at once. */
const MAX_DELAY = 2 ** 31 - 1;

/** The clock and the timers of this machine. A delay in seconds that is longer than a timer takes is cut short. */
export const systemTime = {
  now: (): Date => new Date(),
  after(seconds: number, action: () => void): () => void {
    const timer = setTimeout(action, Math.min(seconds * 1000, MAX_DELAY));
    return () => clearTimeout(timer);
  },
};

export function consoleLog(level: "info" | "warning" | "error", message: string, error?: Error): void {
  const write = { info: console.log, warning: console.warn, error: console.error }[level];
  if (error) write(message, error);
  else write(message);
}
