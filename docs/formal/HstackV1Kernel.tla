---- MODULE HstackV1Kernel ----
EXTENDS Naturals, FiniteSets

CONSTANTS
  Nodes,
  MaxOpenWorktrees,
  MaxMergeDepth,
  MaxTip,
  MaxSnaps

VARIABLES
  (* Submachine A: Graph v2.1 + DR-03 CoW/CAS integration & worktree lifecycle *)
  nodeStatus,
  openWorktrees,
  pendingPublish,
  acceptedTip,
  landedTip,
  mergeDepth,
  runStatus,
  tier3Active,
  (* Submachine B: DR-02 stateful circuit breaker + DR-04 completion gate *)
  cbState,
  lastWriteCbState,
  dirtyTier1,
  postWriteAudit,
  gateVerdict,
  (* Submachine C: DR-05 homeostasis controller + pinned handoff retention *)
  pinnedSnapshots,
  unpinnedCount,
  homeostasisAlarm

vars == <<
  nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip,
  mergeDepth, runStatus, tier3Active,
  cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
  pinnedSnapshots, unpinnedCount, homeostasisAlarm
>>

NodeStates == {
  "pending", "claimed", "running", "sealed", "integrating",
  "accepted", "failed_logic", "held_conflict", "superseded_by_repair"
}

RunStates == {"open", "held", "completed"}
CbStates == {"clear", "blocked", "unlocked_for_digest", "rethink_unvoted"}
AuditStates == {"none", "passed", "rejected"}
GateVerdicts == {"none", "pass", "reject", "escalate"}
SnapIds == {"s1", "s2"}

ActiveWorktreeCount ==
  Cardinality({n \in Nodes : nodeStatus[n] \in {"claimed", "running", "integrating"}})

HasConflictPair ==
  \E n1, n2 \in Nodes : n1 # n2 /\ nodeStatus[n1] = "held_conflict" /\ nodeStatus[n2] = "held_conflict"

ComputeRunStatus(st) ==
  IF \A n \in Nodes : st[n] \in {"accepted", "superseded_by_repair"}
  THEN "completed"
  ELSE IF \E n \in Nodes : st[n] \in {"failed_logic", "held_conflict"}
       THEN "held"
       ELSE "open"

Init ==
  /\ nodeStatus = [n \in Nodes |-> "pending"]
  /\ openWorktrees = 0
  /\ pendingPublish = "NONE"
  /\ acceptedTip = 0
  /\ landedTip = 0
  /\ mergeDepth = 0
  /\ runStatus = "open"
  /\ tier3Active = TRUE
  /\ cbState = "clear"
  /\ lastWriteCbState = "NONE"
  /\ dirtyTier1 = FALSE
  /\ postWriteAudit = "none"
  /\ gateVerdict = "none"
  /\ pinnedSnapshots = {}
  /\ unpinnedCount = 0
  /\ homeostasisAlarm = FALSE

(* ---- Submachine A: Graph v2.1 + DR-03 actions ---- *)

ClaimWriter(n) ==
  /\ n \in Nodes
  /\ nodeStatus[n] = "pending"
  /\ openWorktrees < MaxOpenWorktrees
  /\ pendingPublish = "NONE"
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = "claimed"]
  /\ openWorktrees' = openWorktrees + 1
  /\ runStatus' = ComputeRunStatus(nodeStatus')
  /\ UNCHANGED <<pendingPublish, acceptedTip, landedTip, mergeDepth, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

StartWriter(n) ==
  /\ n \in Nodes
  /\ nodeStatus[n] = "claimed"
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = "running"]
  /\ UNCHANGED <<openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

SealWriter(n) ==
  /\ n \in Nodes
  /\ nodeStatus[n] = "running"
  /\ openWorktrees > 0
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = "sealed"]
  /\ openWorktrees' = openWorktrees - 1
  /\ UNCHANGED <<pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

BeginIntegrate(n) ==
  /\ n \in Nodes
  /\ nodeStatus[n] = "sealed"
  /\ pendingPublish = "NONE"
  /\ openWorktrees < MaxOpenWorktrees
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = "integrating"]
  /\ openWorktrees' = openWorktrees + 1
  /\ UNCHANGED <<pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

PublishIntended(n) ==
  /\ n \in Nodes
  /\ nodeStatus[n] = "integrating"
  /\ pendingPublish = "NONE"
  /\ acceptedTip < MaxTip
  /\ pendingPublish' = n
  /\ UNCHANGED <<nodeStatus, openWorktrees, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

CommitPublished(n) ==
  /\ n \in Nodes
  /\ pendingPublish = n
  /\ nodeStatus[n] = "integrating"
  /\ openWorktrees > 0
  /\ acceptedTip < MaxTip
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = "accepted"]
  /\ openWorktrees' = openWorktrees - 1
  /\ pendingPublish' = "NONE"
  /\ acceptedTip' = acceptedTip + 1
  /\ runStatus' = ComputeRunStatus(nodeStatus')
  /\ gateVerdict' = "none"
  /\ UNCHANGED <<landedTip, mergeDepth, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

FailLogic(n) ==
  /\ n \in Nodes
  /\ nodeStatus[n] = "integrating"
  /\ pendingPublish = "NONE"
  /\ openWorktrees > 0
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = "failed_logic"]
  /\ openWorktrees' = openWorktrees - 1
  /\ runStatus' = ComputeRunStatus(nodeStatus')
  /\ UNCHANGED <<pendingPublish, acceptedTip, landedTip, mergeDepth, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

HoldConflictAndAutoRelease(n) ==
  /\ n \in Nodes
  /\ nodeStatus[n] = "integrating"
  /\ pendingPublish = "NONE"
  /\ openWorktrees > 0
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = "held_conflict"]
  /\ openWorktrees' = openWorktrees - 1
  /\ runStatus' = ComputeRunStatus(nodeStatus')
  /\ UNCHANGED <<pendingPublish, acceptedTip, landedTip, mergeDepth, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

RepairFailedNode(n) ==
  /\ n \in Nodes
  /\ nodeStatus[n] = "failed_logic"
  /\ pendingPublish = "NONE"
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = "pending"]
  /\ runStatus' = ComputeRunStatus(nodeStatus')
  /\ UNCHANGED <<openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

CoDesignMerge(n1, n2) ==
  /\ n1 \in Nodes /\ n2 \in Nodes /\ n1 # n2
  /\ nodeStatus[n1] = "held_conflict"
  /\ nodeStatus[n2] = "held_conflict"
  /\ pendingPublish = "NONE"
  /\ mergeDepth < MaxMergeDepth
  /\ nodeStatus' = [nodeStatus EXCEPT ![n1] = "pending", ![n2] = "superseded_by_repair"]
  /\ mergeDepth' = mergeDepth + 1
  /\ runStatus' = ComputeRunStatus(nodeStatus')
  /\ UNCHANGED <<openWorktrees, pendingPublish, acceptedTip, landedTip, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

LandRun ==
  /\ runStatus = "completed"
  /\ pendingPublish = "NONE"
  /\ acceptedTip > 0
  /\ landedTip < acceptedTip
  /\ landedTip' = acceptedTip
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

(* ---- Submachine B: DR-02 circuit breaker + DR-04 completion gate ---- *)

DestructiveEditBlocked ==
  /\ cbState = "clear"
  /\ cbState' = "blocked"
  /\ gateVerdict' = "none"
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 lastWriteCbState, dirtyTier1, postWriteAudit,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

ChallengerUnlockSigned ==
  /\ cbState = "blocked"
  /\ cbState' = "unlocked_for_digest"
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

ChallengerRethink ==
  /\ cbState = "blocked"
  /\ cbState' = "rethink_unvoted"
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

UserVoteApprove ==
  /\ cbState = "rethink_unvoted"
  /\ cbState' = "unlocked_for_digest"
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

WriteTier1Code ==
  /\ cbState \in {"clear", "unlocked_for_digest"}
  /\ lastWriteCbState' = cbState
  /\ dirtyTier1' = TRUE
  /\ postWriteAudit' = "none"
  /\ gateVerdict' = "none"
  /\ cbState' = "clear"
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

RunPostWriteAuditPass ==
  /\ dirtyTier1 = TRUE
  /\ postWriteAudit # "passed"
  /\ postWriteAudit' = "passed"
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, gateVerdict,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

RunPostWriteAuditReject ==
  /\ dirtyTier1 = TRUE
  /\ postWriteAudit # "rejected"
  /\ postWriteAudit' = "rejected"
  /\ gateVerdict' = "reject"
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

VerifyCompletionEscalate ==
  /\ dirtyTier1 = TRUE
  /\ postWriteAudit = "none"
  /\ gateVerdict' = "escalate"
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

VerifyCompletionReject ==
  /\ \/ cbState = "rethink_unvoted"
     \/ (dirtyTier1 = TRUE /\ postWriteAudit = "rejected")
     \/ (tier3Active = TRUE /\ (runStatus # "completed" \/ landedTip # acceptedTip \/ acceptedTip = 0))
  /\ gateVerdict' = "reject"
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

VerifyCompletionPass ==
  /\ cbState # "rethink_unvoted"
  /\ (dirtyTier1 => postWriteAudit = "passed")
  /\ (tier3Active => (runStatus = "completed" /\ landedTip = acceptedTip /\ acceptedTip > 0))
  /\ gateVerdict' = "pass"
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit,
                 pinnedSnapshots, unpinnedCount, homeostasisAlarm>>

(* ---- Submachine C: DR-05 homeostasis + pinned handoff retention ---- *)

HomeostasisTripSavePinned(s) ==
  /\ s \in SnapIds
  /\ ~homeostasisAlarm
  /\ homeostasisAlarm' = TRUE
  /\ pinnedSnapshots' = pinnedSnapshots \union {s}
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 unpinnedCount>>

SaveUnpinned ==
  /\ unpinnedCount < MaxSnaps
  /\ unpinnedCount' = unpinnedCount + 1
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, homeostasisAlarm>>

ClearUnpinned ==
  /\ unpinnedCount > 0
  /\ unpinnedCount' = 0
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 pinnedSnapshots, homeostasisAlarm>>

UnpinSnapshot(s) ==
  /\ s \in pinnedSnapshots
  /\ (~homeostasisAlarm \/ Cardinality(pinnedSnapshots) > 1)
  /\ pinnedSnapshots' = pinnedSnapshots \ {s}
  /\ UNCHANGED <<nodeStatus, openWorktrees, pendingPublish, acceptedTip, landedTip, mergeDepth, runStatus, tier3Active,
                 cbState, lastWriteCbState, dirtyTier1, postWriteAudit, gateVerdict,
                 unpinnedCount, homeostasisAlarm>>

(* Explicit stutter at valid terminal states so NoDeadlock holds *)
Done ==
  /\ gateVerdict = "pass"
  /\ UNCHANGED vars

Next ==
  \/ \E n \in Nodes :
       \/ ClaimWriter(n)
       \/ StartWriter(n)
       \/ SealWriter(n)
       \/ BeginIntegrate(n)
       \/ PublishIntended(n)
       \/ CommitPublished(n)
       \/ FailLogic(n)
       \/ HoldConflictAndAutoRelease(n)
       \/ RepairFailedNode(n)
  \/ \E n1, n2 \in Nodes : CoDesignMerge(n1, n2)
  \/ LandRun
  \/ DestructiveEditBlocked
  \/ ChallengerUnlockSigned
  \/ ChallengerRethink
  \/ UserVoteApprove
  \/ WriteTier1Code
  \/ RunPostWriteAuditPass
  \/ RunPostWriteAuditReject
  \/ VerifyCompletionEscalate
  \/ VerifyCompletionReject
  \/ VerifyCompletionPass
  \/ \E s \in SnapIds : HomeostasisTripSavePinned(s)
  \/ SaveUnpinned
  \/ ClearUnpinned
  \/ \E s \in SnapIds : UnpinSnapshot(s)
  \/ Done

Spec == Init /\ [][Next]_vars

(* ---- Safety Invariants ---- *)

TypeOK ==
  /\ nodeStatus \in [Nodes -> NodeStates]
  /\ openWorktrees \in 0..MaxOpenWorktrees
  /\ pendingPublish \in (Nodes \union {"NONE"})
  /\ acceptedTip \in 0..MaxTip
  /\ landedTip \in 0..MaxTip
  /\ mergeDepth \in 0..MaxMergeDepth
  /\ runStatus \in RunStates
  /\ tier3Active \in BOOLEAN
  /\ cbState \in CbStates
  /\ lastWriteCbState \in (CbStates \union {"NONE"})
  /\ dirtyTier1 \in BOOLEAN
  /\ postWriteAudit \in AuditStates
  /\ gateVerdict \in GateVerdicts
  /\ pinnedSnapshots \subseteq SnapIds
  /\ unpinnedCount \in 0..MaxSnaps
  /\ homeostasisAlarm \in BOOLEAN

WorktreeSlotBound ==
  /\ openWorktrees >= 0
  /\ openWorktrees <= MaxOpenWorktrees
  /\ openWorktrees = ActiveWorktreeCount

NoOrphanedConflictWorktree ==
  (\A n \in Nodes : nodeStatus[n] \in {"held_conflict", "failed_logic", "accepted", "superseded_by_repair"})
    => openWorktrees = 0

LandedNeverExceedsAccepted ==
  landedTip <= acceptedTip

MergeDepthBounded ==
  mergeDepth <= MaxMergeDepth

CircuitBreakerEnforced ==
  lastWriteCbState \notin {"blocked", "rethink_unvoted"}

Tier1RequiresPostWriteAudit ==
  (gateVerdict = "pass" /\ dirtyTier1) => postWriteAudit = "passed"

Tier3RequiresLandedTip ==
  (gateVerdict = "pass" /\ tier3Active) => (runStatus = "completed" /\ landedTip = acceptedTip /\ acceptedTip > 0)

PinnedSnapshotSurvivesClear ==
  homeostasisAlarm => pinnedSnapshots # {}

====
