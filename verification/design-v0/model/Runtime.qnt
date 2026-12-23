// §5.9. This group belongs to exactly one execution. "tools" represents
// any remaining execution-tagged processes, including outside the group.
module Runtime {
  type Group = { leader: bool, tools: bool, sameIdentity: bool,
    lastOutput: int, toolSince: int, resumes: int, stop: str, steered: bool, groupSignal: bool }
  pure val quiet: Group = { leader: false, tools: false, sameIdentity: true,
    lastOutput: 0, toolSince: 0, resumes: 0, stop: "", steered: false, groupSignal: false }
  pure def idle(g: Group): bool = not(g.leader or g.tools)
  pure def spawn(n: int): Group = { ...quiet, leader: true, lastOutput: n }
  pure def progress(g: Group,n: int,tool: bool): Group =
    { ...g, lastOutput: n, toolSince: n, tools: tool, resumes: 0 }
  pure def stalled(g: Group,n: int,limit: int): bool =
    n-g.lastOutput >= limit or (g.tools and n-g.toolSince >= limit)
  pure def stopGroup(g: Group): Group =
    { ...g, leader: false, groupSignal: g.leader and g.sameIdentity }
  pure def resume(g: Group,n: int): Group =
    { ...spawn(n), resumes: g.resumes+1, steered: g.stop == "tool" }
}
