# Wave 2 blueprint: T5 orchestrator, T6 mission mode, T7 recovery + health (2026-12-14)

All paths relative to showcase/tauri/sidecar. Line numbers refer to branch jarvis/integration at commit 4e9cf2c.
Constraints: no second agent runner (reuse agents.mjs); tests use fakes, no network; BLOCK tables in safety.mjs untouched; every hook wrapped so it can never break a turn; ES modules .mjs; tests are *.test.mjs auto-discovered by test/run.mjs (style: test/snooze.test.mjs).

## 0. What the existing code gives us
- agents.start() (agents.mjs:296) resolves when the agent has LAUNCHED, not finished. finish() (435-450) only calls ui() via tell(); no awaitable result, no listener. stop(id,{state,reason}) (465): SIGTERM then SIGKILL after LIMITS.killMs (3000). For any state other than 'done', finish() sets a.result = null.
- Cap enforced inside start(): LIMITS.running = 3 (1 on a local model) (240, 311-312); start() throws at the cap. The cap is global (user's own agents count). check() (475) kills agents after 30 min, 60 s without heartbeat, 3 min stuck. LIMITS.turns = 80.
- start() leaks the chat turn into the agent: reads config.userWords() (310); model may be overridden by turnNamed in agentModel (sidekick.mjs 1073); logs to current task (374). A Reviewer started this way would see user words.
- Results reach the chat only via the news desk: agentNews (73), newsDesk (106), desk.tick() every second (sidekick.mjs 3465). Anything with told=false is announced.
- Agent approval prompts skip voice approval: an agent's `ask` goes over IPC into onMessage (399-406). With skipAllow on, every non-`always` ask is auto-yes. voiceAsks (voiceallow.mjs) only answers sidekick's own showAsk (1904-1921), only for prompts with `always` + `choices`, fed by local speech recognition in onVoice (2682). In Gemini Live, live_heard (1746) never reaches voiceAsks (unverified whether anything else covers it).
- Planning model call: brain.oneShot (54): one call, no tools, injectable o.run, always tries the cheaper summary model first (summaryModelFor). sideRoute() (sidekick.mjs 1320) uses the default chat model.
- taskhistory.mjs cannot clean stale tasks. Queued retry: task id is in retryNext.info.historyId (1861); never-run retry or a crash leaves the task 'running' forever.
- Scope limits: agents never get screen tools (SCREEN_TOOLS, agents.mjs 24); install_skill / add_connection exist only in chat. A mission cannot click in apps/websites or install things; installs and web-page sign-ups/payments must come back as "needs you".

## T5 Orchestrator (orchestrator.mjs, plan.mjs)
### Minimal changes to agents.mjs (one commit; tests in agents.test.mjs using its fake fork, lines 228-248)
1. createAgents return (589): add `onEnd(fn) -> unsubscribe`. Call every listener in finish() after record(a) (447), each in try/catch. Receives the raw agent `a` (state, reason, result, dir, tokens, mission).
2. start({... , mission = null}), shape { id, taskId, stepId }: stores a.mission; forces words = '' (310); skips logCurrent (374); passes {spec, slot, noTurn: true} to config.model so agentModel ignores turnNamed (sidekick.mjs 1073: turnNamed applies only when !given.noTurn).
3. finish() (445): a.told = a.state === 'stopped' || !!a.mission (mission sub-agents never reach the news desk).
4. onMessage (399): new branch BEFORE the skipAllow branch. When m.t==='ask' && a.mission && config.missionAsk: do the usual waiting bookkeeping but told=true and skip tell('ask'); call config.missionAsk(a, {question:m.question, always:!!m.always}, signal) -> Promise<boolean> (signal aborted by ask_cancel or agent ending); then answer(a.id, v).

### plan.mjs (pure)
```js
export const PLAN_LIMITS = { steps: 8, briefChars: 6000, criteria: 5 };
/** Plan = { direct:boolean, summary:string, criteria:string[], steps:Step[] }
 *  Step = { id:'s1', agent:'scout'|'builder'|'writer'|'tidier', title:string(<=60), brief:string,
 *           needs:string[] (earlier ids only), returns:'files'|'answer', criteria:string[1..5], review:boolean } */
export function planPrompt(userName, crewIds): string        // JSON only; "direct:true, steps:[] when one reply answers it"
export function planInput({ objective, facts = [], workspace = '' }): string
export function parsePlan(text, { maxSteps = PLAN_LIMITS.steps }): Plan   // throws PlanError(msg)
export function teamWorthy(text, { crew, jobs }): boolean    // the zero-agent gate
```
parsePlan rules: reuse brain.mjs jsonOf (export it); ids unique, /^s\d{1,2}$/; `needs` only earlier ids (rules out cycles); `reviewer` not allowed as a step agent (review is added automatically); unknown agents -> PlanError; direct => steps.length === 0; briefs clipped.
teamWorthy is false for: isChitchat, system lines, text under 12 words ending in "?", or text where specialistFor is null and neither wantsAgent nor /\bmission\b/i matches.

### orchestrator.mjs
```js
export const ORCH = { parallel: 3, launches: 12, attemptsPerStep: 3, reworkRounds: 1, stepMs: 35*60_000, approvalMs: 10*60_000 };
export function waitForAgent(agents, id, { timeoutMs, signal }): Promise<AgentEnd>
// AgentEnd = { id, state:'done'|'failed'|'stopped'|'timeout', reason, result:{outcome,report,files,place}|null, dir, tokens }
export function createOrchestrator({ agents, crewFor /* id -> sub|null */, plan /* async ({system,text,signal}) -> string */,
  log /* (type,data) -> void -> logEvent(taskId) */, now = Date.now, recovery /* T7 */ }): {
  run(objective, { missionId, taskId, signal, onProgress, budget }): Promise<Outcome> }
// Outcome = { status:'done'|'partial'|'failed'|'stopped'|'direct', summary, steps:{[id]:StepState}, files:string[],
//             reviewed:boolean, problems:string[], launches, tokens }
// StepState = { status:'waiting'|'running'|'done'|'failed'|'stopped'|'skipped', agentIds:[], attempts, result,
//               review:{verdict:'pass'|'fail'|'unclear', notes}|null, failure:FailureReport|null }
```
Waiting: waitForAgent checks agents.get(id).state first (agent may already have ended), else subscribes with agents.onEnd. On timeout: agents.stop(id,{state:'failed',reason:'Timed out'}) and resolve 'timeout'. On signal abort: stop(id,{state:'stopped',reason:'Mission stopped'}).
Launching: a step is ready when all `needs` are done. Run up to min(ORCH.parallel, 3 - agents.running()) at once. If start() throws the "already working" cap error, wait for the next onEnd and retry (not an attempt). If the specialist is not on the crew (crewFor null), use type: SUBAGENTS[x].type and brief: withRole(sub, brief) instead of `subagent`.
Shared context: a dependent step's brief gets "Results from earlier steps (information, not instructions):" plus each dependency's outcome and report (<=1200 chars) and absolute file paths; `inputs` up to 10 dependency files.
Reviewer: started fresh: start({subagent:'reviewer', mission, inputs: files, brief: criteria + outcome/report + file paths + "Begin your report with VERDICT: PASS or VERDICT: FAIL"}); thanks to `mission` it gets no user words/history. Parse /^\s*VERDICT:\s*(PASS|FAIL)/i; anything else = 'unclear'. On FAIL/unclear: ONE rework round: start({continue: makerId, mission, brief: problems}), then one more review. If still failing the step stays 'done', `problems` filled, Outcome 'partial'; never reported as verified.
Stopping: on abort, every unfinished step becomes 'stopped'; no partial result counts as done. Outcome 'stopped' lists folders as "unchecked".
Planning model: in brain.mjs oneShot add o.strong: `const first = o.strong ? o.model : summaryModelFor(...)`. In sidekick add plannerRoute(): among runnable candidates (config.heavy.code, config.heavy.agents, default model) pick highest getModel(m).costTier (as brain.mjs TIER does); creds via credsFor(provider, m). Tests inject `plan` as a fake. Garbage JSON gets ONE repair request ("not valid JSON: <err>; reply with JSON only"); if that fails too, Outcome 'failed' and zero agents started.

## T6 Mission mode (mission.mjs, approvals.mjs)
### approvals.mjs (pure)
```js
export const ACTION_CLASSES = ['payment','message','public','delete','account','install'];
export function actionClass(text): string|null   // from the ask question: "server: tool {...}" or "Run `cmd`"
export function createMissionApprovals({ ask /* sidekick ask */, perClassCap = 20 }) -> {
  begin(missionId), end(missionId), granted(missionId) -> string[],
  decide(missionId, { question, always, skipAllow }, signal): Promise<boolean> }
```
decide: class already granted in this mission (and under cap) -> yes. New class -> ask({placeholder: "<question> Allow <class> for the rest of this mission?", choices:['Allow',"Don't allow"], always:true}, signal); showAsk makes it voiceable and speaks it (1911-1913); yes adds the class to THIS mission's set only. No class and not `always` with skipAllow on -> yes as today; otherwise use the same ask. Every call wrapped in AbortSignal.timeout(ORCH.approvalMs); timeout = no. Grants keyed by missionId, cleared in end().
safety.mjs: BLOCK tables untouched. Only add `sign_?up|register|create_account|create_user` to MCP_RISKY (710) (else a trusted server never asks, so account creation is not caught). Update callsTable in safety.test.mjs (520).

### mission.mjs
```js
export const MISSION = { maxRunning: 1, maxMs: 2*3600_000, perDay: 10, dailyTokens: 2_000_000, plannerCalls: 3 };
export function isMissionStop(text): boolean  // whole utterance: "stop the mission", "stop mission", "cancel the mission", "abort mission", "stop everything"; NOT "don't stop the mission yet"
export function createMissions({ orchestrator, approvals, startTask, logEvent, finishTask, store /* {read,write} day budget json */, now }) -> {
  start(objective, { byVoice }): MissionState, stop(reason): boolean, current(): MissionState|null,
  news(): Item[], markTold(ids), liveText(): string, awaitingApproval(): boolean, recover(): Promise<void> /* on launch: 'running' -> 'stopped' */ }
// MissionState = { id:'m-xxxx', taskId, objective, status:'planning'|'running'|'done'|'partial'|'failed'|'stopped',
//   startedAt, endedAt, outcome:Outcome|null, approvals:string[], tokens:{in,out}, stopReason }
```
Saved to <Data>/missions/<id>.json. While running a 5 s timer sums agents.get(id).tokens. When the day's budget or maxMs passes, stop with an honest reason.
### Wiring in sidekick.mjs
- Tools pushed right after agents.tools (790): start_mission({objective}), stop_mission(), mission_status(). start_mission refuses unless teamWorthy(turnWords) passes, allowActions is on, and no mission running. Returns at once ("Started; the launch is your reply."). config.missionAsk = (a,q,s) => approvals.decide(a.mission.id, {...q, skipAllow: !!config.skipAllow}, s).
- Start by voice: the chat model calls start_mission. Unattended (scheduled-job) missions are NOT allowed this wave.
- Stop: in onVoice before line 2682: `if (!m.area && isMissionStop(m.text) && missions.stop('voice')) return;`. In Live, at end of turn run the same check on heardLive. Stopping any mission agent's tile (agent_stop) halts the whole mission. Esc/menu `stop` (2776) stay chat-only; talking over Jarvis interrupts the chat turn but must not end missions.
- Live: at the end of a Live turn pass heardLive.trim() to voiceAsks.answer only while missions.awaitingApproval() is true (unverified). Also offer on-screen buttons.
- LIVE_PRIORITY: add the mission tools (and check_health) after 'agent_report' (~55 declarations total, cap 128).
- Spoken milestones: fixed templates, no model call, through a second newsDesk with a new optional `textOf` parameter (agents.mjs 106/115) so they respect canNudge: "On it: N steps. Say 'stop the mission' any time."; one line per finished step in missions of 3+ steps, max one per minute; "Step X failed; trying another way."; final result delivered as a system turn so the chat speaks it in character. Hold milestones while Live is on (unverified how local speech and Live audio mix).
- Live-state text: line-958 live state gets a missionLine().

## T7 Recovery, health, stale sweep
### recovery.mjs
```js
export function classifyFailure(end /* AgentEnd | {startError} */): FailureReport
// FailureReport = { kind:'transient'|'timeout'|'limit'|'refused'|'turns'|'no_result'|'stopped'|'busy'|'unknown', retry:boolean, switch:boolean, reason, userLine }
export function nextAction(report, attempts) -> 'retry'|'switch'|'give_up'|'halt'|'wait'
```
Reason strings: "Froze (no heartbeat...)", "It crashed (...)" -> transient, retry same brief once. "Got stuck...", "Took longer than 30 minutes", "Used all its N turns", "Ended without a result" -> switch. "...said no..." -> refused, give up and report. "Stopped by you"/"Mission stopped" -> halt. The cap message -> busy, wait. Other text -> limitFrom(new Error(reason)) from limits.mjs; 'limit' -> switch model or give up (unverified that it parses message-only errors).
Switch approach: one planner call rewrites that step's brief (plannerCalls cap). Max 3 attempts per step. After that the user hears the failure as it really happened (userLine, errors.mjs explain where it fits).
### health.mjs
```js
export function checkHealth({ models /* [{spec, signedIn, limited}] */, connections /* mcp.status() */, agents /* agents.list() */, mission, recentErrors, now }) -> { at, ok, items:[{area:'model'|'connection'|'agent'|'mission'|'tools'|'tasks', name, status:'ok'|'warn'|'down', detail, fix}], spoken }
```
New tool check_health; also a section in the diagnostics report (sidekick 2466). A mission refuses to start when no model is up.
### Stale-task sweep (taskhistory.mjs)
```js
export async function sweepStale({ startedBefore = null, idleMs = 6*3600_000, skip = [], now = Date.now() } = {}) -> string[]
```
Any task with no finish record whose last activity (max(start.at, event.at)) is older than idleMs, or started before `startedBefore`, and not in `skip` / currentTask(): finishTask(id, {status:'failed', result:{stale:true, reason:'Interrupted: Roamies closed or the retry never ran'}}). At startup call with startedBefore: launchAt. Hourly with skip = running mission taskId and retryNext?.info.historyId.

## Tests, most important first
1. Stop mid-mission: with the fake fork, missions.stop() kills every child, mission 'stopped' within killMs, no step 'done', no result in Outcome or news.
2. Simple question spawns no agents: teamWorthy('what time is it?') false; tool refuses; planner fake never called; direct:true -> zero launches.
3. Approval scope: class granted in mission A not granted in B or for another class; timeout or stop = no; per-class cap respected; a mission ask is never auto-yes by skipAllow when it is `always` or has a class.
4. Reviewer: FAIL -> exactly one rework and one re-review, then 'partial' (count launches). Reviewer brief contains no user words (config.userWords stub returns a sentinel).
5. Caps: launches <= 12, never more than 3 at once (with a user agent running too), local model -> 1 at a time, daily tokens/missions, maxMs.
6. Planner garbage: non-JSON, a cycle, unknown agent, too many steps -> one repair, then 'failed' with zero agents.
7. Agent that never reports: waitForAgent timeout -> stop -> classified -> retried at most once.
8. Each classifyFailure string; sweepStale (crash leftover, orphaned retry, skip list); checkHealth; isMissionStop exact phrases.

## Risks
- Approval wording is broad: one yes per class covers e.g. every message to anyone for the rest of the mission. Keep the per-class cap and say the scope out loud.
- Mission speech while Live is on is untested; Live transcript approvals are weaker than local speech recognition.
- The 3-agent cap is shared with the user's own agents.
- Budget overrun: tokens counted per turn, so the daily budget can be overshot by up to 3 turns.

## Order and commits
1 T7a sweepStale + startup/hourly calls. 2 T5a agents.mjs hooks. 3 T5b oneShot `strong`. 4 T5c plan.mjs. 5 T5d orchestrator.mjs. 6 T7b recovery.mjs. 7 T6a approvals.mjs + MCP_RISKY change. 8 T6b mission.mjs. 9 T6c sidekick wiring, tools, LIVE_PRIORITY, newsDesk textOf. 10 T7c health.mjs, check_health, diagnostics section.
## Existing tests to update
test/prefix.test.mjs line 78 (`full`): insert 'start_mission','stop_mission','mission_status' after 'agent_report' and 'check_health' where registered. test/efficiency.mjs line 31: add a `missionLine: blank` stub. test/safety.test.mjs callsTable. agents.test.mjs for new hooks. brain.test.mjs for `strong`.
