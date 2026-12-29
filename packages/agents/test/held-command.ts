/** A shell command that runs until `release`, and tells when it has started and when it has ended. */
export function holdCommand() {
  const [started, ended] = [Promise.withResolvers<null>(), Promise.withResolvers<null>()];
  const sockets = new Set<Bun.Socket>();
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        sockets.add(socket);
        started.resolve(null);
      },
      data() {},
      close(socket) {
        sockets.delete(socket);
        ended.resolve(null);
      },
    },
  });
  const code = `require("node:net").connect(${server.port}, "127.0.0.1").on("close", () => process.exit()).resume()`;
  return {
    command: `'${process.execPath}' -e '${code}'`,
    started: started.promise,
    ended: ended.promise,
    release: () => {
      for (const socket of sockets) socket.end();
    },
    [Symbol.dispose]: () => server.stop(true),
  };
}
