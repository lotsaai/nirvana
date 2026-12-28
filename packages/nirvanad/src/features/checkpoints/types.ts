export type CheckpointOperation = "PUT" | "GET";

export interface UrlTerms {
  /** The base URL under which the holder of the URL reaches the control plane. */
  readonly origin: string;
  readonly ttl: number;
}
