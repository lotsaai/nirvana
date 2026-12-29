import type { OpenSocket } from "@nirvana/worker";
import WebSocket from "ws";

export const openWebSocket: OpenSocket = (url, token, { opened, received, ponged, closed }) => {
  const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  socket.on("open", opened);
  socket.on("pong", ponged);
  socket.on("message", (data, isBinary) => received(isBinary ? null : data.toString()));
  socket.on("error", (error) => closed(error.message));
  socket.on("close", (code, reason) => closed(`${code} ${reason.toString()}`));
  return { send: (text) => socket.send(text), ping: () => socket.ping(), terminate: () => socket.terminate() };
};

/** Posts JSON to one address, and returns the body of the answer. The timeout is in milliseconds. */
export const postJson =
  (url: string, timeout: number) =>
  async (body: string, signal: AbortSignal): Promise<string> => {
    const headers = { "Content-Type": "application/json" };
    const either = AbortSignal.any([AbortSignal.timeout(timeout), signal]);
    return (await fetch(url, { method: "POST", headers, body, signal: either })).text();
  };
