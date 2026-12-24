module Timeouts {
  import Transport(timeout=2,retries=2,firstDelay=1,lifetime=4,pingEvery=6,pongWait=2).* from "./Transport"
  run slowUploadTest = init.then(begin(File,31)).then(second).then(progress).then(second)
    .expect(wire.phase == "waiting").then(second).expect(wire.phase == "backoff")
    .then(second).then(retry).then(receive(429)).then(second).then(second).then(retry).then(receive(503)).expect(disconnected and wire.pending)
    .then(restored).expect(payloadImmutable and wire.payload == 31)
  run expiredRenewalTest = init.then(begin(Extend,3)).then(second).then(second)
    .then(second).then(retry).then(second).expect(event == "expiry" and disconnected)
  run lostClaimTest = init.then(begin(Acquire,1)).then(handleClaim).then(second).then(second)
    .expect(wire.phase == "backoff" and wire.lastHandled == 0)
    .then(second).then(retry).expect(wire.lastHandled == 0 and wire.count == 1 and wire.payload == 1 and noAcquisitionReplay)
    .then(handleClaim).then(receive(419)).then(second).then(second).then(retry)
    .expect(wire.count == 2 and wire.payload == 1 and wire.lastHandled == 1 and noAcquisitionReplay)
    .then(receive(504)).expect(wire.disposition == "abandon" and not(wire.pending) and abandonedOnlyAfterRetries)
    .then(restored).expect(event == "restore" and noAcquisitionReplay)
  run pingTest = init.then(second).then(second).then(second).then(second).then(second).then(second)
    .expect(event == "ping" and noProbe).then(second).then(second).expect(disconnected)
}
