// The protocol with the guards of the code. Safety runs (TLC, simulation) use this size.
module Lease {
  import LeaseProtocol(Tasks = Set("t1"), Workers = Set("w1", "w2"), MaxAttempts = 2, MaxWrites = 1, MaxExpiries = 2, MaxCrashes = 0,
    MaxRogue = 1, ResultsDelivered = true).* from "./LeaseProtocol"
}
