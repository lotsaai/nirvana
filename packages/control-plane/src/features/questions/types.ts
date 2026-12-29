import type { CommentId, JobId, PullRequestUrl, QuestionProjected, Timestamp } from "@nirvana/wire";

/** The question that ended a job. */
export interface AskedQuestion {
  readonly job: JobId;
  readonly question: QuestionProjected;
  /** Only this agent can continue its session. */
  readonly agent: string;
  readonly agentSessionId: string;
  readonly pr: PullRequestUrl | null;
}

export interface StoredQuestion extends AskedQuestion {
  readonly comment: CommentId;
  readonly createdAt: Timestamp;
  /** It has its one reply. */
  readonly isAnswered: boolean;
}
