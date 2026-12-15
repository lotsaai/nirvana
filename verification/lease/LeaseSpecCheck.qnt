// LeaseSpec at the size TLC and the simulator check it.
module LeaseSpecCheck {
  import LeaseSpec(Tasks = Set("t1", "t2"), MaxAttempts = 2, MaxLog = 3).* from "./LeaseSpec"
}
