module Admin {
  import Registry(targets = Set(0,10,20),supplied = Set(0,1,2)).* from "./Registry"
  run collisionTest = init.then(submit(10,1,true)).then(submit(20,2,true))
    .then(submit(20,1,true)).expect(keyFirst and answer.code == "refused" and index == prev)
    .then(submit(10,0,true)).expect(namesConflict and answer.id == 1)
    .then(endJob(1,false)).then(submit(10,0,true)).expect(freshOrder and answer.id == 3 and singlePR)
  run deletionTest = init.then(submit(10,1,true)).then(endJob(1,true))
    .then(submit(10,1,true)).expect(answer.id == 2 and answer.code == "created")
  run unkeyedTest = init.then(submit(0,0,false)).then(submit(0,0,true))
    .expect(duplicateUnkeyed and index.slots.keys() == Set(1,2))
  run openedTest = init.then(submit(0,1,true)).then(openPR(1,10))
    .then(submit(10,2,true)).expect(namesConflict and answer.id == 1 and singlePR)
    .then(submit(0,1,true)).expect(keyFirst and answer.code == "repeat" and answer.id == 1)
    .then(submit(10,1,true)).expect(keyFirst and answer.code == "refused" and index == prev)
    .then(endJob(1,false)).then(submit(10,2,true)).expect(freshOrder and singlePR)
  run retryTest = init.then(submit(10,1,false))
    .then(submit(10,1,false)).expect(keyFirst and answer.id == 1 and index == prev)
    .then(submit(10,1,true)).expect(keyFirst and answer.id == 1 and index.last == 1)
}
