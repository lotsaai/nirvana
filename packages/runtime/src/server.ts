import { type Endpoint, type EndpointPeer, MAX_READ_BYTES } from "@nirvana/control-plane";

/** Has Bun listen for an endpoint. */
export const listen = (
  { hostname, port }: { readonly hostname: string; readonly port: number },
  endpoint: Endpoint,
): Bun.Server<EndpointPeer> =>
  Bun.serve<EndpointPeer>({
    hostname,
    port,
    development: false,
    // A checkpoint is far larger than what Bun allows by default. Each route has its own limit.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    fetch: (request, server) => endpoint.fetch(request, (peer) => server.upgrade(request, { data: peer })),
    websocket: {
      maxPayloadLength: MAX_READ_BYTES,
      // The control plane probes no worker: the pings of the worker keep its socket open.
      sendPings: false,
      open: (socket) => socket.data.opened({ send: (text) => void socket.send(text), close: (code, reason) => socket.close(code, reason) }),
      message: (socket, message) => socket.data.received(typeof message === "string" ? message : null),
      close: (socket) => socket.data.closed(),
    },
  });
