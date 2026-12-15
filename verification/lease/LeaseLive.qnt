// A smaller size for the liveness runs, where TLC searches for loops. Faults are finite: two expiries, no crash, no rogue frame.
module LeaseLive {
  import LeaseProtocol(Tasks = Set("t1"), Workers = Set("w1", "w2"), MaxAttempts = 2, MaxWrites = 1, MaxExpiries = 2, MaxCrashes = 0,
    MaxRogue = 0, ResultsDelivered = true).* from "./LeaseProtocol"
}
