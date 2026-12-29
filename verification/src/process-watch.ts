import { connect } from "node:net";
import { within } from "./waiting.ts";

type ProcessKind = "agent" | "left_behind";

/** What a process says about itself. The names in its environment, and not the values, which can be secret. */
interface Announcement {
  readonly kind: ProcessKind;
  readonly execution_id: string | null;
  readonly env: readonly string[];
}

const ANSWER_TIMEOUT_MS = 5000;

/**
 * A process that a daemon under test has started, directly or not. It holds a connection to the harness for as long as it
 * lives, whatever ends it, and it ends when the harness closes that. So no process id is needed, on any system.
 */
export class WatchedProcess {
  readonly kind: ProcessKind;
  /** NIRVANA_EXECUTION_ID in its environment. */
  readonly executionId: string | null;
  readonly env: readonly string[];
  readonly #socket: Bun.Socket<Connection>;
  readonly #ended = Promise.withResolvers<false>();
  readonly #asking: (() => void)[] = [];

  constructor({ kind, execution_id, env }: Announcement, socket: Bun.Socket<Connection>) {
    this.kind = kind;
    this.executionId = execution_id;
    this.env = env;
    this.#socket = socket;
  }

  /** Asks the process. One that neither answers nor has ended counts as alive. */
  async isAlive(timeoutMs = ANSWER_TIMEOUT_MS): Promise<boolean> {
    const answer = Promise.withResolvers<true>();
    this.#asking.push(() => answer.resolve(true));
    this.#socket.write("ping\n");
    try {
      return await within(Promise.race([this.#ended.promise, answer.promise]), timeoutMs, "answer of a process");
    } catch {
      return true;
    }
  }

  /** Ends the process. Rejects when it is still there after that. */
  async end(): Promise<void> {
    this.#socket.end();
    await within(this.#ended.promise, ANSWER_TIMEOUT_MS, `end of ${this}`);
  }

  answered(): void {
    this.#asking.shift()?.();
  }

  closed(): void {
    this.#ended.resolve(false);
  }

  toString(): string {
    return `${this.kind} of execution ${this.executionId ?? "unknown"}`;
  }
}

interface Connection {
  text: string;
  process: WatchedProcess | null;
}

/** Knows the processes that have called `announce` with its port. */
export class ProcessWatch {
  /** All that have announced themselves, in order, those that have ended included. */
  readonly processes: WatchedProcess[] = [];
  readonly #server = Bun.listen<Connection>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: (socket) => {
        socket.data = { text: "", process: null };
      },
      data: (socket, bytes) => {
        const { data } = socket;
        const lines = (data.text + bytes.toString()).split("\n");
        data.text = lines.pop() ?? "";
        for (const line of lines) {
          if (data.process) {
            data.process.answered();
            continue;
          }
          data.process = new WatchedProcess(JSON.parse(line), socket);
          this.processes.push(data.process);
          socket.write("ok\n");
        }
      },
      close: ({ data }) => data.process?.closed(),
    },
  });

  get port(): number {
    return this.#server.port;
  }

  async alive(): Promise<WatchedProcess[]> {
    const answers = await Promise.all(this.processes.map(async (process) => ((await process.isAlive()) ? [process] : [])));
    return answers.flat();
  }

  /** Ends every process that is left. No other can announce itself from now on. */
  stop(): void {
    this.#server.stop(true);
  }
}

/** Lets the harness watch this process from now on. Rejects when there is no harness, and the process must then end. */
export async function announce(port: number, kind: ProcessKind): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<null>();
  const socket = connect(port, "127.0.0.1");
  let isWatched = false;
  let text = "";
  socket.on("data", (bytes: Buffer) => {
    const lines = (text + bytes.toString()).split("\n");
    text = lines.pop() ?? "";
    for (const line of lines) {
      if (line === "ping") socket.write("pong\n");
      else {
        isWatched = true;
        resolve(null);
      }
    }
  });
  const lost = () => {
    if (isWatched) process.exit(1);
    reject(new Error(`no harness listens on port ${port}`));
  };
  socket.on("error", lost);
  socket.on("end", lost);
  socket.on("close", lost);
  const announcement: Announcement = { kind, execution_id: process.env.NIRVANA_EXECUTION_ID ?? null, env: Object.keys(process.env) };
  socket.write(`${JSON.stringify(announcement)}\n`);
  await promise;
}
