// allow: SIZE_OK - the batch promotion state machine and its crash continuations share one WAL/ref protocol.
import { dirname, join } from "node:path";
import { covers } from "./admission.mjs";
import { gatePolicy, validatedArtifact } from "./attempts.mjs";
import { aimd, decide, key } from "./bisect.mjs";
import { canonical, gateKey } from "./fingerprint.mjs";
import { digest, directory, getBlob, nextCandidateId, reclaimRefLocks, syncDir, updateRef, withIntent } from "./gc.mjs";
import { commitTree, commonDir, hasObject, isAncestor, repoConfigDigest, revParse } from "./git.mjs";
import { recordVerified } from "./incremental.mjs";
import { withLock } from "./lock.mjs";
import { mergeTree } from "./merge-tree.mjs";
import { validateReceipt } from "./reducer.mjs";
import { graphError, Receipt, validateRunRecords, V2_WRITE_ERROR } from "./schema.mjs";
import { readState, transaction } from "./wal-store.mjs";
import { measureGate } from "./verify-gate.mjs";
import { candidateLockReason, candidatePath, chainId, chainRefs, provision, release, sealIndexPath, tmpPath } from "./worktree.mjs";
import { autoRelease, sealedEvidenceFile } from "./write-attempts.mjs";
import { recordPersistentAntigen } from "../v1/antigen-store.mjs";

export function resolveIntegratorAntigenDataDir(ctx, env = process.env) {
  return ctx?.antigenDataDir || env?.CLAUDE_PLUGIN_DATA || env?.PLUGIN_DATA || env?.HSTACK_DATA_DIR || "";
}

function recordIntegratorAntigens(ctx, workspace, nodes, signature, severity = 1.0) {
  const dataDir = resolveIntegratorAntigenDataDir(ctx);
  if (!dataDir || !workspace) return;
  try {
    for (const node of nodes) {
      for (const relPath of (node?.writeScope ?? ["*"]).slice(0, 8)) {
        recordPersistentAntigen({
          cwd: workspace,
          gitRoot: workspace,
          dataDir,
          path: relPath,
          signature,
          severity,
        });
      }
    }
  } catch {
  }
}

const diverged = "ERR_INTEGRATION_DIVERGED", tampered = "ERR_REPO_CONFIG_TAMPERED", interaction = "ERR_BATCH_INTERACTION";
const zero = oid => "0".repeat(oid.length);
const cas = id => `cas://sha256/${id}`;
const range = n => Array.from({ length: n }, (_, i) => i);
const changedConfig = async s => await repoConfigDigest(s.workspace) !== s.repoConfigDigest;
const head = ctx => withLock(ctx.root, () => readState(ctx.root, ctx.run));
const busy = () => graphError("ERR_GATE_IN_PROGRESS", "Candidate gate already reserved");
const stale = () => graphError("ERR_NOT_READY", "Candidate no longer current");
const membersOf = (s, c) => c.orderedAttempts.map(a => s.nodes[a.nodeId]);
const put = (io, value) => io.put(Buffer.from(canonical(value)));
const held = (n, reason) => Object.assign(n, { status: "held_integration", heldReason: reason });
const summary = n => ({ nodeId: n.id, status: n.status, ...(n.heldReason && { reason: n.heldReason }) });
const response = (s, n, cid) => ({ runId: s.runId, status: n.status, nodeId: n.id, candidateId: cid,
  acceptedTip: s.acceptedTip, generation: s.integrationGeneration, ...(n.heldReason && { reason: n.heldReason }) });
const listed = (s, c, nodes, extra) => ({ ...response(s, nodes[0], c.candidateId), ...(nodes.length > 1 && { nodes: nodes.map(summary) }), ...extra });
const bisecting = s => Object.values(s.candidates).find(c => c.state === "bisecting");
const pending = s => Object.values(s.candidates).find(c => c.state === "gating" || (c.state === "green" && !bisecting(s)));
const publishable = s => Object.values(s.candidates).find(c => c.state === "green" && c.generation === s.integrationGeneration && c.orderedAttempts.length);
const queue = s => Object.values(s.nodes).filter(n => n.status === "sealed").sort((a, b) =>
  a.priority - b.priority || a.topoRank - b.topoRank || (a.id < b.id ? -1 : 1));

const scopesOverlap = (a = [], b = []) => a.some(x => b.some(y => covers(x, y) || covers(y, x)));

// The head plus later nodes with the same gate, never flaky ones: they integrate alone through the B=1 path.
export function selected(s) {
  const [first, ...rest] = queue(s);
  if (!first) return [];
  const { Bmax, B0, partialOrder } = s.policy.integration, size = Bmax > 1 ? s.currentBatchSize ?? B0 : 1;
  if (size === 1 || first.flaky) return [first];
  const gate = canonical(gatePolicy(first));
  const compatible = rest.filter(n => !n.flaky && canonical(gatePolicy(n)) === gate);
  if (!partialOrder) return [first, ...compatible].slice(0, size);
  // Speculative partial-order selection: keep only mutually orthogonal non-overlapping scopes in one wave.
  const picked = [first];
  for (const node of compatible) {
    if (picked.length >= size) break;
    const orthogonal = picked.every(p =>
      !node.dependsOn.includes(p.id) && !p.dependsOn.includes(node.id) &&
      !scopesOverlap(p.writeScope, node.writeScope) &&
      !scopesOverlap(p.writeScope, node.readScope) && !scopesOverlap(node.writeScope, p.readScope));
    if (orthogonal) picked.push(node);
  }
  return picked;
}

function transition(ctx, request, apply) {
  return transaction(ctx.root, ctx.run, request, async (s, io) => {
    if (s?.schemaVersion !== 2) throw graphError(V2_WRITE_ERROR, "Write integration requires a v2 run");
    const result = await apply(s, io);
    ctx.refresh(s);
    return { state: validateRunRecords(s), response: result };
  });
}

// Verdict records are the only bisection state: the next probe is re-derived from them on every call.
async function decision(io, s, batch) {
  const records = await Promise.all(batch.checkReceiptIds.map(async id => JSON.parse(await io.get(cas(id)))));
  const ids = batch.orderedAttempts.map(a => a.nodeId);
  const deps = Object.fromEntries(ids.map((id, i) => [i, ids.flatMap((other, j) => s.nodes[id].dependsOn.includes(other) ? [j] : [])]));
  const verdicts = Object.fromEntries(records.map(r => [key(r.members), r.verdict]));
  const pol = s.policy.integration;
  if (pol.mode === "bayesian") {
    return {
      records,
      ...decide({
        size: ids.length,
        deps,
        records,
        verdicts,
        mode: "bayesian",
        alpha: pol.noiseAlpha ?? 0.08,
        beta: pol.noiseBeta ?? 0.005,
        confidenceThreshold: pol.confidenceThreshold ?? 0.9,
      }),
    };
  }
  return { records, ...decide({ size: ids.length, deps, verdicts }) };
}

async function build(ctx, plan) {
  const { s, cid, nodes, batch } = plan, ours = s.acceptedTip ?? s.startBase;
  let reason = plan.reason, links = [], stop;
  const prefix = plan.probe && nodes.length ? nodes.every((n, i) => n.id === batch.orderedAttempts[i].nodeId) : false;
  if (!reason && plan.probe && (!nodes.length || prefix)) {
    const commit = nodes.length ? await revParse(s.workspace, `${batch.candidateCommit}~${batch.orderedAttempts.length - nodes.length}`) : ours;
    const tree = commit && await revParse(s.workspace, `${commit}^{tree}`);
    if (tree) links = [{ commit, tree }]; else reason = diverged;
  } else if (!reason) {
    let previous = ours, sec = 0;
    for (const [i, n] of nodes.entries()) {
      const a = n.attempt;
      sec = Math.max(sec, a.claimSec);
      try {
        const merge = await mergeTree(s.workspace, { base: a.baseSha, ours: previous, theirs: a.sealedCommit });
        if (merge.kind === "conflict") { stop = { index: i, merge }; break; }
        previous = await commitTree(s.workspace, { tree: merge.tree, parents: [previous, a.sealedCommit], dateSec: sec,
          message: `hstack integrate ${s.runId}/${chainId(cid, i + 1)}` });
        links.push({ commit: previous, tree: merge.tree });
      } catch (error) {
        if (!["ERR_GIT_MERGE_INPUT", "ERR_GIT_MERGE_FAILED"].includes(error.code)) throw error;
        stop = { index: i, reason: error.code };
        break;
      }
    }
  }
  const reused = plan.probe && (!nodes.length || prefix);
  const used = nodes.slice(0, reused ? nodes.length : links.length), id = `cand-${cid}`;
  let winner = false;
  await transition(ctx, { type: "ReceiptDelivered", opId: `@hstack-verifier/${ctx.opId}`, payload: ctx.payload }, async (state, io) => {
    if (pending(state)) throw busy();
    const same = plan.probe ? bisecting(state)?.candidateId === batch.candidateId &&
        canonical((await decision(io, state, bisecting(state))).probe) === canonical(plan.set) :
      canonical(selected(state).slice(0, nodes.length).map(n => n.id)) === canonical(nodes.map(n => n.id));
    if (nextCandidateId(state) !== cid || !same || nodes.some(n => { const m = state.nodes[n.id], a = n.attempt;
      return m.attempt.sealedCommit !== a.sealedCommit || m.attempt.epoch !== a.epoch || m.attempt.graphRev !== a.graphRev; })) throw stale();
    if (await changedConfig(state)) reason = tampered;
    if (await revParse(state.workspace, state.integrationRef) !== state.acceptedTip) reason = diverged;
    const pins = reused ? batch.pinRefs.slice(0, nodes.length) : chainRefs(s.runId, cid, links.length);
    // A probe whose merge stopped records only an error verdict: it must leave no pin under an id that stays unused.
    if (!reason && !reused && !(plan.probe && stop)) {
      for (const [i, pin] of pins.entries()) {
        const existing = await revParse(s.workspace, pin);
        if (existing === null) await updateRef(s.workspace, [pin, links[i].commit, zero(links[i].commit)]);
        else if (existing !== links[i].commit) reason = diverged;
      }
    }
    const heldNodes = [];
    const holdStopped = async (n, stopped) => {
      if (stopped.merge) {
        n.conflict = { paths: stopped.merge.paths, messagesUri: await io.put(stopped.merge.messages) };
        Object.assign(n, { status: "held_conflict", heldReason: "ERR_MERGE_CONFLICT" });
        n.receiptUri = await put(io, { reason: n.heldReason, conflict: n.conflict });
      } else held(n, stopped.reason);
    };
    let out;
    if (plan.probe && (reason || (stop && !reused))) {
      const batchState = bisecting(state);
      if (reason) {
        for (const m of membersOf(state, batchState)) held(m, reason);
        const { records } = await decision(io, state, batchState);
        for (const c of [batchState, ...records.map(r => state.candidates[r.candidateId]).filter(Boolean)]) c.state = "discarded";
        out = listed(state, batchState, membersOf(state, batchState));
      } else {
        batchState.checkReceiptIds.push((await put(io, { members: plan.set, candidateId: null, candidateCommit: null, verdict: "error",
          measuredUri: null })).slice("cas://sha256/".length));
        out = await resolve(state, io, batchState, await decision(io, state, batchState));
      }
    } else if (reason || !links.length) {
      const node = state.nodes[nodes[0].id];
      if (reason) held(node, reason);
      else await holdStopped(node, stop);
      out = response(state, node, cid);
    } else {
      const candidateNodes = used.map(n => state.nodes[n.id]), tops = !plan.probe, commit = links.at(-1).commit;
      state.candidates[cid] = { candidateId: cid, generation: s.integrationGeneration,
        orderedAttempts: candidateNodes.map(n => ({ runId: s.runId, nodeId: n.id, epoch: n.attempt.epoch, graphRev: n.attempt.graphRev })),
        workerOids: candidateNodes.map(n => n.attempt.sealedCommit), expectedTip: ours, candidateTree: links.at(-1).tree, candidateCommit: commit,
        scopeDiffDigest: candidateNodes.length === 1 ? candidateNodes[0].attempt.scopeDiffDigest : digest(Buffer.from(canonical(candidateNodes.map(n => n.attempt.scopeDiffDigest)))),
        pinRefs: pins, gateKey: null, checkReceiptIds: [], promotionOp: ctx.opId, state: "gating" };
      if (tops) for (const n of candidateNodes) Object.assign(n, { status: "integrating" }), n.attempt.candidateId = cid;
      if (tops && stop) {
        const skipped = state.nodes[nodes[stop.index].id];
        await holdStopped(skipped, stop);
        heldNodes.push(summary(skipped));
      }
      const first = candidateNodes[0] ?? state.nodes[batch.orderedAttempts[0].nodeId];
      state.worktrees[id] = { kind: "candidate", ...(candidateNodes[0] && { nodeId: first.id, epoch: first.attempt.epoch }),
        path: candidatePath(ctx.root, s.runId, cid), tmpDir: tmpPath(ctx.root, s.runId, id),
        lockReason: candidateLockReason(s.runId, cid), phase: "planned", settled: false };
      winner = true;
      out = { ...response(state, first, cid), requestDigest: ctx.requestDigest, ...(heldNodes.length && { held: heldNodes }) };
    }
    return { requestDigest: ctx.requestDigest, ...out };
  });
  if (winner) await gate(ctx, cid);
}

async function gate(ctx, cid) {
  const id = `cand-${cid}`, lock = await directory(ctx.root, ["runs", ctx.run, "worktree-locks", id]);
  await withLock(lock, async () => {
    const s = await head(ctx), c = s.candidates[cid], w = s.worktrees[id], probe = bisecting(s), nodes = membersOf(s, c);
    const g = nodes[0] ?? s.nodes[probe?.orderedAttempts[0]?.nodeId];
    if (c.state !== "gating" || !g || nodes.some(n => n.status !== "integrating")) throw stale();
    const receipts = await Promise.all(nodes.map(async n => JSON.parse(await getBlob(ctx.root, n.workerReceiptUri))));
    const subjectDigest = nodes.length ? receipts[0].provenance.factDigest : digest(Buffer.from(c.candidateCommit));
    const location = { workspace: s.workspace, path: w.path, tmpDir: w.tmpDir };
    const { env } = await provision({ ...location, reason: w.lockReason, baseSha: c.candidateCommit, include: s.worktreeInclude });
    let first;
    const diagnostics = [];
    const cowIsolation = s.policy.integration.cowIsolation ?? "none";
    try {
      const measure = () => measureGate({ argv: g.gateArgv, cwd: w.path, timeoutMs: g.timeoutMs, subjectDigest,
        env: { ...process.env, ...env }, ...(cowIsolation !== "none" && { isolation: cowIsolation }) });
      first = await measure();
      if (g.flaky && !probe && (first.exitCode !== 0 || first.signal || first.timedOut)) {
        for (let i = 0; i < s.limits.maxFlakyDiagnostics; i++) {
          try { diagnostics.push(await measure()); } catch (error) {
            if (error.code !== "ERR_GATE_SPAWN") throw error;
            diagnostics.push({ error: error.code, argv: g.gateArgv, subjectDigest });
          }
        }
      }
    } finally { await release({ ...location, sealIndex: sealIndexPath(ctx.root, s.runId, id) }); }
    await transition(ctx, { type: "GateMeasured", opId: `@hstack-gate-proof/${ctx.opId}`, payload: ctx.payload }, async (state, io) => {
      const cand = state.candidates[cid], batch = bisecting(state), live = membersOf(state, cand);
      if (cand.state === "discarded") {
        Object.assign(state.worktrees[id], { phase: "released", settled: true });
        return { ...response(state, state.nodes[g.id], cid), discarded: true };
      }
      if (cand.state !== "gating" || live.some(n => n.status !== "integrating" || (!batch && n.attempt.candidateId !== cid)) ||
          (batch && probe?.candidateId !== batch.candidateId)) throw stale();
      cand.measuredUri = await put(io, { first, diagnostics });
      Object.assign(state.worktrees[id], { phase: "released", settled: true });
      const gateLogUri = await put(io, first), ok = first.exitCode === 0 && !first.signal && !first.timedOut;
      if (live[0] && !batch) live[0].attempt.gateLogUri = gateLogUri;
      const { Bmax, B0, K } = state.policy.integration;
      if (!batch && Bmax > 1) [state.currentBatchSize, state.consecutiveGreen] = aimd(state.currentBatchSize ?? B0, state.consecutiveGreen ?? 0, ok, { Bmax, K });
      if (ok) {
        for (const [i, n] of live.entries()) {
          const logUri = i === 0 ? gateLogUri : await put(io, { ...first, subjectDigest: receipts[i].provenance.factDigest });
          const checked = Receipt(await validateReceipt(receipts[i], { ...io, workspaceRoot: s.workspace, gateLogUri: logUri,
            evidenceFile: sealedEvidenceFile(s.workspace, cand.workerOids[i]), maxInlineBytesPerNode: s.limits.maxInlineBytesPerNode,
            maxInlineBytesPerWave: s.limits.maxInlineBytesPerWave }));
          cand.checkReceiptIds.push((await put(io, checked)).slice("cas://sha256/".length));
        }
        cand.gateKey = gateKey({ ...gatePolicy(g), candidateTree: cand.candidateTree, environment: state.environment });
        cand.state = "green";
      } else cand.state = !batch && live.length > 1 ? "bisecting" : "red";
      if (batch) {
        const members = live.map(n => batch.orderedAttempts.findIndex(a => a.nodeId === n.id));
        batch.checkReceiptIds.push((await put(io, { members, candidateId: cid, candidateCommit: cand.candidateCommit,
          verdict: ok ? "green" : "red", measuredUri: cand.measuredUri })).slice("cas://sha256/".length));
        const next = await decision(io, state, batch);
        return next.probe ? listed(state, batch, membersOf(state, batch), { status: "bisecting" }) : resolve(state, io, batch, next, ctx);
      }
      if (ok) return { ...listed(state, cand, live), receiptUri: cas(cand.checkReceiptIds[0]) };
      if (cand.state === "bisecting") return listed(state, cand, live, { status: "bisecting" });
      const node = live[0];
      Object.assign(node, { status: g.flaky ? "held_flaky" : "failed_logic", heldReason: g.flaky ? "ERR_FLAKY_GATE" : "ERR_GATE_FAILED" });
      node.receiptUri = await put(io, { candidateCommit: cand.candidateCommit, measuredUri: cand.measuredUri, reason: node.heldReason });
      if (!g.flaky) {
        recordIntegratorAntigens(ctx, state.workspace, [node], `gate_failed:${node.id}`, 1.0);
      }
      if (g.flaky) {
        node.firstFailureUri = gateLogUri;
        node.diagnosticUris = await Promise.all(diagnostics.map(d => put(io, d)));
      } else node.failedExecKeys = [...new Set([...(node.failedExecKeys ?? []), node.execKey])];
      return response(state, node, cid);
    });
  });
}

// Settle a finished bisection in the same transaction as its last verdict: blame, publish target, and who goes back to sealed.
async function resolve(state, io, batch, d, ctx = null) {
  const nodes = membersOf(state, batch), size = nodes.length;
  const byKey = new Map();
  const latestGreenByKey = new Map();
  for (const r of d.records) {
    const k = key(r.members);
    byKey.set(k, r);
    if (r.verdict === "green") latestGreenByKey.set(k, r);
  }
  // Only a genuinely green verdict record may serve as a publish target; never promote a red probe.
  const greenRec = d.publish ? latestGreenByKey.get(key(range(d.publish))) ?? null : null;
  const target = greenRec ? state.candidates[greenRec.candidateId] : null;
  const evidence = d.outcome === "unresolved" || d.blame.length === size ? batch : state.candidates[byKey.get(key(d.blame))?.candidateId] ?? batch;
  for (const c of [batch, ...d.records.map(r => state.candidates[r.candidateId]).filter(Boolean)]) {
    c.state = c === target ? "green" : c === evidence && d.outcome !== "clean_flake" ? "red" : "discarded";
  }
  const blamedIds = d.blame.map(i => nodes[i].id);
  const sharedUri = ["interaction", "unresolved"].includes(d.outcome) ? await put(io, { reason: interaction,
    failureSet: blamedIds, candidateCommit: evidence.candidateCommit, measuredUri: evidence.measuredUri,
    verdicts: batch.checkReceiptIds.map(cas),
    ...(d.outcome === "interaction" && blamedIds.length >= 2 && { interactionPairs: [blamedIds] }),
    ...(d.bayesian && { bayesian: d.bayesian }),
    ...(d.outcome === "unresolved" && { unresolved: d.cause }) }) : null;
  for (const [i, n] of nodes.entries()) {
    if (i < d.publish && target) n.attempt.candidateId = target.candidateId;
    else if (d.blame.includes(i) && d.outcome === "culprit") {
      Object.assign(n, { status: "failed_logic", heldReason: "ERR_GATE_FAILED" });
      n.receiptUri = await put(io, { candidateCommit: evidence.candidateCommit, measuredUri: evidence.measuredUri, reason: n.heldReason,
        ...(d.bayesian && { bayesian: d.bayesian }) });
      n.failedExecKeys = [...new Set([...(n.failedExecKeys ?? []), n.execKey])];
    } else if (d.blame.includes(i)) {
      Object.assign(n, { status: "held_conflict", heldReason: interaction, receiptUri: sharedUri });
      delete n.attempt.candidateId;
    } else {
      n.status = "sealed";
      delete n.attempt.candidateId;
    }
  }
  if (d.outcome === "interaction" && blamedIds.length >= 2) {
    recordIntegratorAntigens(
      ctx,
      state.workspace,
      d.blame.map((i) => nodes[i]).filter(Boolean),
      `interaction:${[...blamedIds].sort().join("+")}`,
      1.3,
    );
  } else if (d.outcome === "culprit" && blamedIds.length >= 1) {
    recordIntegratorAntigens(
      ctx,
      state.workspace,
      d.blame.map((i) => nodes[i]).filter(Boolean),
      `gate_failed:${blamedIds[0]}`,
      1.0,
    );
  }
  const status = (d.publish && target) ? "integrating" : d.outcome === "culprit" ? "failed_logic" : d.outcome === "baseline" ? "sealed" : "held_conflict";
  return listed(state, batch, nodes, { status, ...(d.outcome === "baseline" && { diagnostic: "baseline_red" }),
    ...(d.outcome === "clean_flake" && { diagnostic: "clean_flake_recovered" }) });
}

const publishPayload = (ctx, p) => ({ command: "publish", runId: ctx.run, ...p });
async function intend(ctx, p) {
  await transition(ctx, { type: "PublishIntended", opId: `@hstack-publish/${p.promotionOp}`, payload: publishPayload(ctx, p) }, async s => {
    const c = s.candidates[p.candidateId], nodes = membersOf(s, c);
    if (s.integrationGeneration !== c.generation || c.state !== "green" || !c.measuredUri || !nodes.length ||
        nodes.some(n => n.status !== "integrating")) throw stale();
    if (await changedConfig(s)) { for (const n of nodes) held(n, tampered); c.state = "discarded"; }
    else s.pendingPublish = p;
    return listed(s, c, nodes);
  });
}

async function finish(ctx, p, repair) {
  const suffix = repair ? `/repair/${repair}` : "";
  const payload = publishPayload(ctx, p);
  return transition(ctx, { type: repair ? "PublishRepaired" : "Published",
    opId: `@hstack-published/${p.promotionOp}${suffix}`, payload }, async (s, io) => {
    const c = s.candidates[p.candidateId], nodes = membersOf(s, c);
    if ((repair ? s.lastPublished : s.pendingPublish)?.candidateId !== p.candidateId ||
        (repair ? s.publishRepairs + 1 !== repair : c.state !== "green" || nodes.some(n => n.status !== "integrating"))) throw stale();
    const current = await revParse(s.workspace, p.ref);
    let matches = current === p.new;
    if (!matches && (current ?? zero(p.new)) === p.old && await hasObject(s.workspace, p.new) &&
        (repair || await revParse(s.workspace, c.pinRefs.at(-1)) === p.new)) {
      try {
        await updateRef(s.workspace, ["--create-reflog", "-m", `hstack ${s.runId} ${c.candidateId} g${p.generation}`, p.ref, p.new, p.old]);
        matches = true;
      } catch (error) {
        if (error.code !== "ERR_GIT_FAILED" || await revParse(s.workspace, p.ref) === current) throw error;
      }
    }
    if (matches) {
      const dir = await commonDir(s.workspace);
      await syncDir(dirname(join(dir, p.ref)));
      await syncDir(dir);
      matches = await revParse(s.workspace, p.ref) === p.new;
    }
    if (!matches) {
      for (const n of nodes) held(n, diverged);
      if (!repair) { c.state = "discarded"; s.pendingPublish = null; }
    } else if (repair) s.publishRepairs = repair;
    else {
      for (const [i, n] of nodes.entries()) {
        const receiptUri = cas(c.checkReceiptIds[i]), checked = JSON.parse(await io.get(receiptUri));
        Object.assign(n, { status: "accepted", receiptUri, artifactDigest: await validatedArtifact(checked, io),
          gateKey: c.gateKey, sealedCommit: c.workerOids[i] });
        n.attempt.gateLogUri = checked.verifierEvidence.logUri;
        recordVerified(s, n, checked);
      }
      Object.assign(s, { acceptedTip: p.new, integrationGeneration: p.generation + 1, lastPublished: p, pendingPublish: null });
      c.state = "published";
    }
    return { ...listed(s, c, nodes), tokenPath: nodes[0].attempt.instructionPath };
  });
}

const releasableWorkerStatuses = new Set(["accepted", "failed_logic", "held_flaky", "held_conflict"]);

// One worktree release per op id: a transaction replays by op id, so members after the first get a derived one.
// The derived id starts with a reserved prefix, which dispatch refuses from a host, so no host op id can equal it.
async function releaseWorkers(ctx, ids) {
  const s = await head(ctx);
  for (const [i, id] of ids.entries()) {
    const n = s.nodes[id], w = Object.values(s.worktrees).find(w => w.kind === "worker" && w.nodeId === id && w.epoch === n.attempt?.epoch);
    if (w && w.phase !== "released" && releasableWorkerStatuses.has(n.status)) {
      await autoRelease(i ? { ...ctx, opId: `@hstack-worktree/m${i}/${ctx.opId}` } : ctx, w.instructionPath, n.status);
    }
  }
}

// Idempotently reclaim any settled worker worktree whose node already reached a terminal or repairable state
// (for example after a crash between status persistence and post-transaction worktree release).
async function sweepReleasableWorkers(ctx) {
  const s = await head(ctx);
  if (s?.schemaVersion !== 2) return;
  for (const [wtId, w] of Object.entries(s.worktrees)) {
    if (w.kind !== "worker" || !w.settled || w.phase === "released") continue;
    const n = s.nodes[w.nodeId];
    if (!n) continue;
    const staleAttempt = n.attempt?.epoch !== w.epoch || n.highestIssuedEpoch !== w.epoch;
    if (staleAttempt || releasableWorkerStatuses.has(n.status)) {
      await autoRelease({ ...ctx, opId: `@hstack-worktree/sweep/${wtId}` }, w.instructionPath, staleAttempt ? "stale" : n.status);
    }
  }
}

export async function recoverPublication(ctx, state) {
  const s = state ?? await head(ctx);
  if (s?.schemaVersion !== 2) return s;
  if (s.pendingPublish) {
    const p = s.pendingPublish, result = await finish(ctx, p, 0);
    if (p.promotionOp !== ctx.opId) {
      await releaseWorkers({ ...ctx, opId: p.promotionOp, payload: publishPayload(ctx, p) }, (result.nodes ?? [result]).map(n => n.nodeId));
    }
  }
  else if (s.lastPublished && (await revParse(s.workspace, s.integrationRef) ?? zero(s.startBase)) === s.lastPublished.old) {
    await finish(ctx, s.lastPublished, s.publishRepairs + 1);
  } else return s;
  return head(ctx);
}

export async function collectGit(root, run) {
  return withLock(root, async () => {
    const s = await readState(root, run);
    if (s?.schemaVersion !== 2) throw graphError("ERR_GRAPH_SCHEMA", "Git GC requires a v2 run");
    return withIntent(root, run, async ({ abandoned }) => {
      if (abandoned) await reclaimRefLocks(s);
      const removed = [], retained = [];
      if (s.acceptedTip) retained.push(s.integrationRef);
      const prune = async (ref, oid, dead) => {
        const current = await revParse(s.workspace, ref);
        if (current === null) return;
        if (!dead || current !== oid) { retained.push(ref); return; }
        await updateRef(s.workspace, ["-d", ref, oid]);
        removed.push(ref);
      };
      for (const n of Object.values(s.nodes)) {
        const a = n.attempt;
        if (a?.pinRef) await prune(a.pinRef, a.sealedCommit, n.status === "accepted" && s.acceptedTip &&
          await isAncestor(s.workspace, a.sealedCommit, s.acceptedTip));
      }
      // A chain pin may be shared by a batch and its prefix probes: it is dead only when every candidate naming it is.
      const pins = new Map();
      for (const c of Object.values(s.candidates)) {
        const dead = ["published", "discarded"].includes(c.state) && c.generation < s.integrationGeneration;
        for (const [i, ref] of c.pinRefs.entries()) {
          if (!ref.startsWith(`refs/hstack/cand/${run}/`)) continue;
          const seen = pins.get(ref);
          pins.set(ref, { oid: seen?.oid ?? `${c.candidateCommit}~${c.pinRefs.length - 1 - i}`, dead: (seen?.dead ?? true) && dead });
        }
      }
      for (const [ref, { oid, dead }] of pins) await prune(ref, await revParse(s.workspace, oid), dead);
      return { removed, retained };
    });
  });
}

class Step extends Error {
  constructor(plan) { super("Continue outside the WAL lock"); this.plan = plan; }
}

const tipReason = async s => await revParse(s.workspace, s.integrationRef) !== s.acceptedTip ? diverged :
  await changedConfig(s) ? tampered : undefined;

// Pre-checks for a new batch's head; a later member that fails the ancestor check only shortens the batch.
async function planned(s, cid) {
  const tip = s.acceptedTip ?? s.startBase, batch = selected(s), nodes = [];
  if (!batch.length) throw new Step({ idle: true });
  const bad = async n => !await isAncestor(s.workspace, n.attempt.baseSha, tip) || !await isAncestor(s.workspace, n.attempt.baseSha, n.attempt.sealedCommit);
  const reason = await tipReason(s) ?? (await bad(batch[0]) ? "ERR_GIT_MERGE_FAILED" : undefined);
  for (const n of reason ? batch.slice(0, 1) : batch) { if (nodes.length && await bad(n)) break; nodes.push(n); }
  return { s, cid, nodes, reason };
}

export async function integrate(ctx) {
  await recoverPublication(ctx);
  await sweepReleasableWorkers(ctx);
  for (;;) {
    try {
      const result = await transition(ctx, { type: "Integrated", opId: ctx.opId, payload: ctx.payload, guard: ctx.guard }, async (s, io) => {
        if (s.pendingPublish) throw new Step({ finish: s.pendingPublish });
        const built = io.responseOf(`@hstack-verifier/${ctx.opId}`);
        if (built && built.requestDigest !== ctx.requestDigest) throw graphError("ERR_OP_CONFLICT", "Candidate reservation differs");
        if (built) {
          const { requestDigest, ...result } = built, proof = io.responseOf(`@hstack-gate-proof/${ctx.opId}`);
          const final = r => {
            const ids = [...new Set([r.nodeId, ...[proof?.nodes, built.held, r.nodes].flatMap(l => (l ?? []).map(n => n.nodeId))])];
            const { held: _, ...plain } = r;
            return ids.length > 1 ? { ...plain, nodes: ids.map(id => summary(s.nodes[id])) } : plain;
          };
          if (built.status !== "integrating") return final(result);
          const c = s.candidates[built.candidateId];
          if (c.state === "gating") throw busy();
          const published = io.responseOf(`@hstack-published/${ctx.opId}`);
          if (published) {
            const { tokenPath, ...done } = published;
            return final(done);
          }
          const next = publishable(s);
          if (next && !bisecting(s)) throw new Step({ intent: { candidateId: next.candidateId, generation: next.generation,
            promotionOp: ctx.opId, requestDigest: ctx.requestDigest, ref: s.integrationRef, old: s.acceptedTip ?? zero(s.startBase), new: next.candidateCommit } });
          return final(proof ?? response(s, s.nodes[built.nodeId], c.candidateId));
        }
        if (pending(s)) throw busy();
        const batch = bisecting(s), cid = nextCandidateId(s);
        if (!batch) throw new Step(await planned(s, cid));
        const next = await decision(io, s, batch), ids = batch.orderedAttempts.map(a => a.nodeId);
        if (!next.probe) throw graphError("ERR_NOT_READY", "Bisection already decided");
        throw new Step({ s, cid, probe: true, batch, set: next.probe, nodes: next.probe.map(i => s.nodes[ids[i]]), reason: await tipReason(s) });
      });
      if (result.nodeId) await releaseWorkers(ctx, (result.nodes ?? [result]).map(n => n.nodeId));
      return result;
    } catch (error) {
      if (!(error instanceof Step)) throw error;
      const plan = error.plan;
      if (plan.idle) return { status: "idle" };
      if (plan.finish) await finish(ctx, plan.finish, 0);
      else if (plan.intent) await intend(ctx, plan.intent);
      else await build(ctx, plan);
    }
  }
}
