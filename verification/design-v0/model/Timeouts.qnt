module Timeouts {
  import Transport(timeout=2,retries=1,firstDelay=1,lifetime=4,pingEvery=6,pongWait=2).* from "./Transport"
  run slowUploadTest = init.then(begin(File,31)).then(second).then(progress).then(second)
    .expect(wire.phase == "waiting").then(second).expect(wire.phase == "backoff")
    .then(second).then(retry).then(receive(429)).expect(disconnected and wire.pending)
    .then(restored).expect(immutable and wire.payload == 31)
  run expiredRenewalTest = init.then(begin(Extend,3)).then(second).then(second)
    .then(second).then(retry).then(second).expect(event == "expiry" and disconnected)
  run lostClaimTest = init.then(begin(Acquire,1)).then(second).then(second)
    .expect(wire.disposition == "abandon" and not(wire.pending))
  run pingTest = init.then(second).then(second).then(second).then(second).then(second).then(second)
    .expect(event == "ping" and noProbe).then(second).then(second).expect(disconnected)
}
