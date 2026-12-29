import type { ControlIdentities } from "@nirvana/control-plane";
import { commentId, executionId, jobId, leaseId, subscriptionId, workerId } from "@nirvana/wire";

/** Valid ids in increasing order. What was made is kept by kind. */
export class Identities implements ControlIdentities {
  readonly #workerToken: string;
  #workers = 0;
  readonly made = { workers: [] as string[], jobs: [] as string[], leases: [] as string[], executions: [] as string[] };
  #count = 0;

  constructor(workerToken: string) {
    this.#workerToken = workerToken;
  }

  #next(): string {
    this.#count += 1;
    return `01950000-0000-7000-8000-${this.#count.toString(16).padStart(12, "0")}`;
  }

  #keep(ids: string[]): string {
    const id = this.#next();
    ids.push(id);
    return id;
  }

  newWorkerId = () => workerId(this.#keep(this.made.workers));
  newJobId = () => jobId(this.#keep(this.made.jobs));
  newLeaseId = () => leaseId(this.#keep(this.made.leases));
  newExecutionId = () => executionId(this.#keep(this.made.executions));
  newCommentId = () => commentId(this.#next());
  newSubscriptionId = () => subscriptionId(this.#next());
  /** The first is the token as it was given. */
  newWorkerToken = () => {
    this.#workers += 1;
    return this.#workers === 1 ? this.#workerToken : `${this.#workerToken}-${this.#workers}`;
  };
}
