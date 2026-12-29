/** Where the library says what nobody asked about. */
export type Log = (level: "info" | "warning" | "error", message: string, error?: Error) => void;
