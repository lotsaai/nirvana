/** What an application has said, instead of the console. */
export class Messages {
  readonly entries: { readonly level: "info" | "warning" | "error"; readonly message: string; readonly error: Error | null }[] = [];

  readonly log = (level: "info" | "warning" | "error", message: string, error?: Error): void => {
    this.entries.push({ level, message, error: error ?? null });
  };
}
