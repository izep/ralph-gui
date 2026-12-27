import { randomUUID } from "crypto";
import path from "path";
import { readFile, writeFile, mkdir } from "fs/promises";
import {
  PLAN_PROMPT,
  DEV_PROMPT,
  QA_PROMPT,
  MEMORY_MD,
  DEFAULT_EPIC,
  DEFAULT_PROMPTS,
  isPromptFile,
} from "./templates.js";
import { TaskManager, type StatusData } from "./task-manager.js";
import { LLMCaller, type LLMCallOpts } from "./llm-caller.js";
import { copilotAgentUsesJsonlLog } from "../shared/copilotLogFormat.js";
import {
  parseRemainingTasks,
  parseBlockedInfo,
  parseJsonTaskList,
  planOutputIsComplete,
  epicFrontmatterIsComplete,
  parseResearchPrompts,
  snippetForLog,
  PLAN_PARSE_RETRY_INSTRUCTION,
} from "./parse-output.js";
import { RalphFileManager } from "./ralph-file-manager.js";
import { SettingsManager, DEFAULT_SETTINGS, timeoutMinutesToMs, type Settings } from "./settings-manager.js";
import { GitManager } from "./git-manager.js";
import {
  checkDockerHost,
  ensureDockerAgentRunning,
  resolveComposeFile,
  resolveDockerSocketPath,
} from "./docker-runner.js";
import { DockerPool, ensureDockerPool } from "./docker-pool.js";
import { acquireRepoLoopLock, releaseRepoLoopLock } from "./loop-lock.js";
import {
  isProtectedEpicBaseBranch,
  mergesPerTaskToEpicBase,
  usesWorkBranchStaging,
} from "../shared/docker-merge-strategy.js";

const DEFAULT_EPIC_NORMALIZED = DEFAULT_EPIC.replace(/\r\n/g, "\n").trim();

export interface LoopCallbacks {
  onLog: (line: string) => void;
  onLoopStatus: (status: string, error: string | null) => void;
  onTasksUpdated: (data: StatusData) => void;
}

// --- Loop Class ---

export class RalphLoop {
  readonly repoRoot: string;
  readonly ralphDir: string;
  private readonly loopOwnerId = randomUUID();
  private running = false;
  private activeRunPromise: Promise<void> | null = null;
  private runGeneration = 0;
  private stopRequestedRunId: number | null = null;
  private cb: LoopCallbacks;
  private taskManager: TaskManager;
  private fileManager: RalphFileManager;
  private settingsManager: SettingsManager;
  private gitManager: GitManager;
  private llmCaller: LLMCaller;
  private completedEpic = false;
  private dockerPool: DockerPool | null = null;
  /** When true, per-task merges into epic base are paused after a conflict. */
  private epicBaseMergePaused = false;
  /** Simple async mutex for TaskManager writes during parallel execution. */
  private taskWriteLock: Promise<void> = Promise.resolve();

  constructor(repoRoot: string, callbacks: LoopCallbacks) {
    this.repoRoot = path.resolve(repoRoot);
    this.ralphDir = path.join(this.repoRoot, "ralph");
    this.cb = callbacks;
    this.taskManager = new TaskManager(this.ralphDir, (data) => callbacks.onTasksUpdated(data));
    this.fileManager = new RalphFileManager(this.ralphDir);
    this.settingsManager = new SettingsManager(this.ralphDir);
    this.gitManager = new GitManager(this.repoRoot);
    this.llmCaller = new LLMCaller(() => this.running, (line) => this.cb.onLog(line));
  }

  get isRunning() {
    return this.running;
  }

  // --- Bootstrap ---

  async bootstrap(): Promise<void> {
    await this.fileManager.bootstrap(
      PLAN_PROMPT,
      DEV_PROMPT,
      QA_PROMPT,
      MEMORY_MD,
      DEFAULT_EPIC,
      JSON.stringify(DEFAULT_SETTINGS, null, 2)
    );
  }

  get didCompleteEpic() {
    return this.completedEpic;
  }

  private buildLlmCallOpts(s: Settings, phase: "plan" | "dev" | "qa" | "backlog", slot?: { containerIndex?: number; worktreeCwd?: string }): LLMCallOpts {
    const tag = phase === "backlog" ? "plan" : phase;
    return {
      agentBackend: s.agentBackend,
      phase: tag,
      copilotOutputFormat: s.copilotOutputFormat,
      reasoningEffort:
        phase === "dev"
          ? s.devReasoningEffort
          : phase === "qa"
            ? s.qaReasoningEffort
            : undefined,
      fleetMode: phase === "dev" || phase === "qa" ? s.fleetMode : false,
      useDocker: s.useDocker,
      dockerComposeFile: s.dockerComposeFile,
      dockerService: s.dockerService,
      dockerContainerIndex: slot?.containerIndex,
      dockerWorktreeCwd: slot?.worktreeCwd,
      timeoutMs: timeoutMinutesToMs(s.agentTimeoutMinutes),
      idleTimeoutMs: timeoutMinutesToMs(s.agentIdleTimeoutMinutes),
      maxConsecutiveRepeats: s.agentMaxConsecutiveRepeats,
      onProgress: (line, stream) => {
        const suffix = stream === "stderr" ? " (stderr)" : "";
        const scope = s.useDocker
          ? slot?.containerIndex != null ? `docker:slot${slot.containerIndex}` : "docker"
          : s.agentBackend;
        this.cb.onLog(`[${tag}/${scope}]${suffix} ${line}`);
      },
    };
  }

  /** Run `fn` exclusively — queued writes to TaskManager use this to avoid races. */
  private withTaskLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.taskWriteLock.then(() => fn());
    this.taskWriteLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  // --- Git helpers ---

  async getCurrentBranch(): Promise<string> {
    return this.gitManager.getCurrentBranch();
  }

  // --- Requirements check ---

  async checkRequirements(): Promise<string | null> {
    const settings = await this.settingsManager.read();
    if (settings.requirementsFile) {
      try {
        await readFile(path.join(this.repoRoot, settings.requirementsFile), "utf-8");
        return settings.requirementsFile;
      } catch {
        return null;
      }
    }
    return this.gitManager.checkRequirements();
  }

  // --- Epic ---

  async readEpic(): Promise<string> {
    const settings = await this.settingsManager.read();
    const epicFile = settings.epicFile || "ralph/epic.md";
    try {
      return await readFile(path.join(this.repoRoot, epicFile), "utf-8");
    } catch {
      return "";
    }
  }

  async writeEpic(content: string): Promise<void> {
    const settings = await this.settingsManager.read();
    const epicFile = settings.epicFile || "ralph/epic.md";
    const epicPath = path.join(this.repoRoot, epicFile);
    await mkdir(path.dirname(epicPath), { recursive: true });
    await writeFile(epicPath, content, "utf-8");
  }

  // --- Start / Stop ---

  async start(): Promise<{ ok: boolean; error?: string }> {
    if (this.running) return { ok: false, error: "Loop is already running" };

    await this.waitForIdle();

    const epicConfigured = await this.isEpicConfigured();
    if (!epicConfigured) {
      return {
        ok: false,
        error: "Epic is not configured. Fill out the epic file before starting the loop.",
      };
    }

    const reqFile = await this.checkRequirements();
    if (!reqFile) {
      return {
        ok: false,
        error: "No requirements document found. Add a requirements.md to the repo root before starting.",
      };
    }

    // Docker pre-flight check
    const settings = await this.settingsManager.read();
    if (settings.useDocker) {
      const dockerCheck = await checkDockerHost();
      if (!dockerCheck.ok) {
        this.cb.onLog(`[system] Docker check failed: ${dockerCheck.message}`);
        return { ok: false, error: dockerCheck.message };
      }

      const composeFile = resolveComposeFile(settings, this.repoRoot);
      const service = settings.dockerService || "ralph-agent";
      const poolSize = settings.dockerPoolSize ?? 1;
      const ensure = await ensureDockerAgentRunning(
        composeFile,
        service,
        this.repoRoot,
        (line) => this.cb.onLog(line),
        settings.agentBackend,
        {
          installedBackends: settings.dockerInstalledBackends,
          validateSocketMount: settings.dockerMountSocket,
          dockerSocketPath: resolveDockerSocketPath(),
        },
      );
      if (!ensure.ok) {
        this.cb.onLog(`[system] ${ensure.message}`);
        return { ok: false, error: ensure.message };
      }
      if (ensure.missingClis?.length) {
        this.cb.onLog(
          `[system] Warning: the following CLIs are not installed in the image: ${ensure.missingClis.join(", ")}. Rebuild with the appropriate INSTALL_* build args.`,
        );
      }

      // If pool > 1, scale the service and initialize the pool allocator.
      if (poolSize > 1 && (settings.dockerParallelTasks || settings.dockerPlanParallel)) {
        this.cb.onLog(`[system] Scaling Docker pool to ${poolSize} containers…`);
        try {
          await ensureDockerPool(composeFile, service, poolSize, this.repoRoot);
        } catch (err) {
          return { ok: false, error: `Failed to scale Docker pool: ${String(err)}` };
        }
        this.dockerPool = new DockerPool(poolSize);
        this.dockerPool.init();
        this.cb.onLog(`[system] Docker pool ready (${poolSize} slots).`);
      }

      // Capture epic base branch and optionally create work branch
      const currentBranch = await this.gitManager.getCurrentBranch();
      const hasCommits = await this.gitManager.hasAnyCommits();
      if (!hasCommits) {
        const branchHint = currentBranch ? ` on branch '${currentBranch}'` : "";
        return {
          ok: false,
          error:
            `Repository has no commits yet${branchHint}. ` +
            "Create an initial commit before starting with Docker.",
        };
      }
      if (!currentBranch || currentBranch === "HEAD") {
        return {
          ok: false,
          error: "Repository is in detached HEAD state. Check out a branch before starting with Docker.",
        };
      }

      const epicBaseBranch = currentBranch;
      let dockerWorkBranch = settings.dockerWorkBranch;
      const perTaskToEpicBase = mergesPerTaskToEpicBase(settings);

      if (perTaskToEpicBase) {
        if (await this.gitManager.hasMergeInProgress()) {
          return {
            ok: false,
            error:
              `Branch '${epicBaseBranch}' has a merge in progress. ` +
              "Resolve or abort the merge before starting the loop.",
          };
        }
        if (isProtectedEpicBaseBranch(epicBaseBranch)) {
          this.cb.onLog(
            `[system] Warning: epic base branch is '${epicBaseBranch}'. ` +
            "Per-task merges will land directly on this branch. Prefer a dedicated integration branch.",
          );
        }
        try {
          await this.gitManager.createOrCheckoutBranch(epicBaseBranch, epicBaseBranch);
          this.cb.onLog(
            `[system] Merge strategy: per-task into epic base (${epicBaseBranch}). ` +
            "Parallel slots merge after each task completes.",
          );
        } catch (err) {
          return {
            ok: false,
            error: `Failed to check out epic base branch '${epicBaseBranch}': ${String(err)}`,
          };
        }
        dockerWorkBranch = "";
      } else if (usesWorkBranchStaging(settings)) {
        // Generate a deterministic work branch name if not already set
        if (!dockerWorkBranch || dockerWorkBranch === currentBranch) {
          const epicSlug = path.basename(settings.epicFile || "epic").replace(/\.[^.]+$/, "");
          const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
          dockerWorkBranch = `ralph/epic-${epicSlug}-${dateStr}`;
        }
        try {
          await this.gitManager.createOrCheckoutBranch(dockerWorkBranch, epicBaseBranch);
          this.cb.onLog(`[system] Work branch: ${dockerWorkBranch} (base: ${epicBaseBranch})`);
        } catch (err) {
          return {
            ok: false,
            error: `Failed to create work branch '${dockerWorkBranch}': ${String(err)}`,
          };
        }
      }

      // Persist captured branch info to settings
      await this.settingsManager.write({
        ...settings,
        epicBaseBranch,
        dockerWorkBranch: usesWorkBranchStaging(settings) ? dockerWorkBranch : "",
      });
    }

    try {
      acquireRepoLoopLock(this.repoRoot, this.loopOwnerId);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const runId = ++this.runGeneration;
    this.epicBaseMergePaused = false;
    this.running = true;
    this.completedEpic = false;
    this.stopRequestedRunId = null;
    this.cb.onLoopStatus("running", null);
    this.cb.onLog(`[ralph] Ralph loop started (requirements: ${reqFile})`);

    // Run in background — don't await
    const runPromise = this.runLoop();
    this.activeRunPromise = runPromise;
    runPromise
      .then(async () => {
        await this.autoMergeOnFinish(runId);
        this.finishRun(runId);
      })
      .catch((err: Error) => {
        this.finishRun(runId, err);
      })
      .finally(() => {
        if (this.activeRunPromise === runPromise) {
          this.activeRunPromise = null;
        }
      });

    return { ok: true };
  }

  stop(): { ok: boolean; error?: string } {
    if (!this.running) return { ok: false, error: "Loop is not running" };
    this.stopRequestedRunId = this.runGeneration;
    this.running = false;
    this.llmCaller.stop();
    this.dockerPool?.stopAll();
    this.dockerPool = null;
    releaseRepoLoopLock(this.repoRoot, this.loopOwnerId);
    this.cb.onLoopStatus("stopped", null);
    this.cb.onLog("[ralph] Ralph loop stopped by user");
    return { ok: true };
  }

  async restart(): Promise<{ ok: boolean; error?: string }> {
    if (this.running) this.stop();
    await this.waitForIdle();
    return this.start();
  }

  async shutdown(): Promise<void> {
    if (this.running) {
      this.stop();
    }
    await this.waitForIdle();
  }

  // --- Backlog Refresh ---

  private refreshing = false;

  get isRefreshing() {
    return this.refreshing;
  }

  async refreshBacklog(): Promise<{ ok: boolean; error?: string }> {
    if (this.refreshing) return { ok: false, error: "Backlog refresh already in progress" };

    const reqFile = await this.checkRequirements();
    if (!reqFile) {
      return { ok: false, error: "No requirements document found" };
    }

    this.refreshing = true;
    this.cb.onLog("[ralph] Refreshing backlog...");

    try {
      await this.bootstrap();
      const settings = await this.settingsManager.read();
      const planPrompt = await this.buildPrompt("plan-prompt.md", settings);
      const refreshInstruction = [
        "## Backlog Refresh Mode",
        "Refresh the task list only.",
        "Do not include <task-id>.",
        "Do not include implementation-ready task prose.",
      ].join("\n");
      const fullPlanPrompt = planPrompt + "---\n" + refreshInstruction;
      const output = await this.llmCaller.call(
        fullPlanPrompt,
        settings.planModel,
        this.repoRoot,
        this.buildLlmCallOpts(settings, "backlog"),
      );

      if (output.includes("<status>complete</status>") || planOutputIsComplete(output)) {
        // Project complete — clear backlog
        const data = await this.taskManager.readStatus();
        data.tasks = data.tasks.filter((t) => t.status !== "backlog");
        await this.taskManager.writeStatus(data);
        this.cb.onLog("[ralph] Backlog refresh: project appears complete");
      } else {
        let synced = await this.persistPlanTaskList(output, "[ralph] Backlog refresh:");
        if (synced === 0) {
          const retryOutput = await this.llmCaller.call(
            fullPlanPrompt + "\n---\n" + PLAN_PARSE_RETRY_INSTRUCTION,
            settings.planModel,
            this.repoRoot,
            this.buildLlmCallOpts(settings, "backlog"),
          );
          if (retryOutput.includes("<status>complete</status>") || planOutputIsComplete(retryOutput)) {
            const data = await this.taskManager.readStatus();
            data.tasks = data.tasks.filter((t) => t.status !== "backlog");
            await this.taskManager.writeStatus(data);
            this.cb.onLog("[ralph] Backlog refresh: project appears complete");
          } else {
            synced = await this.persistPlanTaskList(
              retryOutput,
              "[ralph] Backlog refresh:",
            );
            if (synced === 0) {
              this.cb.onLog("[ralph] Backlog refresh: no tasks parsed from output");
            }
          }
        }
      }
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.cb.onLog(`[ralph] Backlog refresh failed: ${msg}`);
      return { ok: false, error: msg };
    } finally {
      this.refreshing = false;
    }
  }

  // --- Timing helper ---

  private elapsed(startMs: number): string {
    const ms = Date.now() - startMs;
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
  }

  private async completeEpicFromPlan(totalLLMCalls: number, logLine: string): Promise<void> {
    this.cb.onLog(logLine);
    this.completedEpic = true;
    const statusData = await this.taskManager.readStatus();
    statusData.tasks = statusData.tasks.filter((t) => t.status !== "backlog");
    statusData.totalLLMCalls = totalLLMCalls;
    statusData.nextTask = {
      taskId: null,
      content: "",
      updatedAt: new Date().toISOString(),
    };
    statusData.feedback = {
      taskId: null,
      content: "",
      updatedAt: new Date().toISOString(),
    };
    await this.taskManager.writeStatus(statusData);
  }

  /** Parse plan stdout and write backlog. Returns how many tasks were synced. */
  private async persistPlanTaskList(output: string, logPrefix: string): Promise<number> {
    const parsedTaskList = parseJsonTaskList(output);
    if (parsedTaskList.length > 0) {
      await this.taskManager.syncBacklogTasks(parsedTaskList);
      this.cb.onLog(
        `${logPrefix} Synced ${parsedTaskList.length} tasks from plan output (json)`,
      );
      return parsedTaskList.length;
    }
    const remainingTasks = parseRemainingTasks(output);
    if (remainingTasks.length > 0) {
      await this.taskManager.syncBacklogTasksByTitle(remainingTasks);
      this.cb.onLog(
        `${logPrefix} Synced ${remainingTasks.length} tasks from plan output`,
      );
      return remainingTasks.length;
    }
    this.cb.onLog(
      `[ralph] Plan output had no parseable task list — Kanban not updated. Snippet: ${snippetForLog(output)}`,
    );
    return 0;
  }

  private async logKanbanInFlight(): Promise<void> {
    const data = await this.taskManager.readStatus();
    const inflight = data.tasks.filter(
      (t) => t.status === "inProgress" || t.status === "inQa" || t.status === "blocked",
    );
    if (inflight.length <= 1) return;
    const ids = inflight.map((t) => `#${t.id} ${t.status}`).join(", ");
    this.cb.onLog(`[ralph] Kanban: ${inflight.length} tasks in flight (${ids})`);
  }

  // --- Main Loop ---

  private async runLoop(): Promise<void> {
    await this.bootstrap();

    let iteration = 0;
    let totalLLMCalls = 0;
    const activeRunId = randomUUID();

    // Initialize — preserve existing tasks, only reset session counters
    const initSettings = await this.settingsManager.read();
    const existingStatus = await this.taskManager.readStatus();
    await this.taskManager.beginRun(activeRunId, initSettings.maxLLMCalls);
    const statusAfterBeginRun = await this.taskManager.readStatus();
    await this.taskManager.writeStatus({
      ...statusAfterBeginRun,
      nextTask: {
        taskId: null,
        content: "",
        updatedAt: new Date().toISOString(),
      },
      feedback: {
        taskId: null,
        content: "",
        updatedAt: new Date().toISOString(),
      },
    });

    let tasksSincePlan = 0;

    // Smart resume: if a task was interrupted mid-dev or mid-QA, resume it
    const resumeTask = existingStatus.tasks.find(
      (t) => t.status === "inProgress" || t.status === "inQa"
    );
    if (resumeTask && this.running) {
      const isQa = resumeTask.status === "inQa";
      this.cb.onLog(
        `[ralph] Resuming ${isQa ? "QA" : "dev"} for task #${resumeTask.id}: ${resumeTask.title}`
      );
      const taskContent = `## Task: ${resumeTask.title}\n\n${resumeTask.description}`;
      await this.taskManager.setNextTaskContent(resumeTask.id, taskContent);
      const resumeResult = await this.runDevQALoop(
        resumeTask.id,
        resumeTask.title,
        taskContent,
        totalLLMCalls,
        isQa,
        activeRunId,
      );
      totalLLMCalls = resumeResult.totalLLMCalls;
      tasksSincePlan = 1;
    }

    const boardAfterResume = await this.taskManager.readStatus();
    const remainingAfterResume = boardAfterResume.tasks.filter(
      (t) => t.status === "backlog" || t.status === "inProgress" || t.status === "inQa",
    );
    if (
      remainingAfterResume.length === 0 &&
      epicFrontmatterIsComplete(await this.readEpic())
    ) {
      this.cb.onLog(
        "[ralph] Epic is already marked complete with no remaining board work — skipping agents.",
      );
      this.completedEpic = true;
      return;
    }

    while (this.running) {
      // Re-read settings each iteration to pick up control panel changes
      const settings = await this.settingsManager.read();
      if (totalLLMCalls >= settings.maxLLMCalls) {
        this.cb.onLog(
          `[ralph] Max LLM calls reached (${totalLLMCalls}/${settings.maxLLMCalls})`
        );
        break;
      }

      // Check if we should skip planning (use cached backlog instead)
      const currentStatus = await this.taskManager.readStatus();
      const backlogCount = currentStatus.tasks.filter((t) => t.status === "backlog").length;
      const shouldPlan =
        (iteration === 0 && backlogCount === 0) ||
        tasksSincePlan >= settings.planFrequency ||
        backlogCount < settings.minBacklogSize;

      iteration++;

      if (!shouldPlan && backlogCount > 0) {
        // Pick the first backlog task without re-planning
        const nextBacklog = currentStatus.tasks.find((t) => t.status === "backlog");
        if (nextBacklog) {
          this.cb.onLog(`[ralph] Skipping plan phase (${backlogCount} backlog tasks, plan every ${settings.planFrequency} tasks)`);
          const effectiveTaskId = nextBacklog.id;
          const title = nextBacklog.title;

          await this.taskManager.setTaskStatus(
            effectiveTaskId,
            "inProgress",
            totalLLMCalls,
            settings.maxLLMCalls,
          );

          // Build a task description for dev/QA from the stored entry
          const nextTaskContent = `## Task: ${nextBacklog.title}\n\n${nextBacklog.description}`;
          await this.taskManager.setNextTaskContent(effectiveTaskId, nextTaskContent);

          // --- Dev + QA loop (shared with plan-based path) ---
          const devResult = await this.runDevQALoop(
            effectiveTaskId,
            title,
            nextTaskContent,
            totalLLMCalls,
            false,
            activeRunId,
          );
          totalLLMCalls = devResult.totalLLMCalls;
          tasksSincePlan++;
          continue;
        }
      }

      this.cb.onLog(`[ralph] Planning iteration #${iteration}...`);
      tasksSincePlan = 0;

      // --- Plan phase ---
      const planPrompt = await this.buildPrompt("plan-prompt.md", settings);
      let nextTaskContent: string;
      const planStart = Date.now();
      try {
        nextTaskContent = await this.llmCaller.call(
          planPrompt,
          settings.planModel,
          this.repoRoot,
          this.buildLlmCallOpts(settings, "plan"),
        );
      } catch (err) {
        throw new Error(`Plan phase failed: ${err}`);
      }
      totalLLMCalls++;
      this.cb.onLog(`[ralph] Planning iteration #${iteration} finished in ${this.elapsed(planStart)}`);

      if (planOutputIsComplete(nextTaskContent)) {
        await this.completeEpicFromPlan(
          totalLLMCalls,
          `[ralph] All tasks completed after ${iteration - 1} tasks.`,
        );
        break;
      }

      // Loop engine owns task-status.json: parse plan stdout and persist backlog.
      let synced = await this.persistPlanTaskList(nextTaskContent, "[ralph]");
      if (synced === 0) {
        this.cb.onLog("[ralph] Retrying plan once with a JSON-only correction prompt.");
        const retryStart = Date.now();
        try {
          nextTaskContent = await this.llmCaller.call(
            planPrompt + "\n---\n" + PLAN_PARSE_RETRY_INSTRUCTION,
            settings.planModel,
            this.repoRoot,
            this.buildLlmCallOpts(settings, "plan"),
          );
        } catch (err) {
          throw new Error(`Plan retry failed: ${err}`);
        }
        totalLLMCalls++;
        this.cb.onLog(
          `[ralph] Plan retry finished in ${this.elapsed(retryStart)}`,
        );
        if (planOutputIsComplete(nextTaskContent)) {
          await this.completeEpicFromPlan(
            totalLLMCalls,
            `[ralph] All tasks completed after ${iteration - 1} tasks.`,
          );
          break;
        }
        synced = await this.persistPlanTaskList(nextTaskContent, "[ralph]");
        if (synced === 0) {
          const existing = await this.taskManager.readStatus();
          const hasBacklog = existing.tasks.some((t) => t.status === "backlog");
          if (hasBacklog) {
            this.cb.onLog(
              "[ralph] Plan output was unparseable after retry; keeping existing backlog.",
            );
          } else {
            throw new Error(
              "Plan produced no parseable task list after retry — stopping to avoid a replan loop.",
            );
          }
        }
      }

      // --- Parallel plan research sub-jobs (stretch, gated by dockerPlanParallel) ---
      if (
        this.dockerPool &&
        settings.dockerPlanParallel &&
        (settings.dockerPoolSize ?? 1) > 1
      ) {
        const researchPrompts = parseResearchPrompts(nextTaskContent);
        if (researchPrompts.length > 0) {
          this.cb.onLog(
            `[system] Plan parallel: dispatching ${researchPrompts.length} research sub-job(s)…`,
          );
          const pool = this.dockerPool;
          const subJobs = researchPrompts.map(async (prompt) => {
            const slot = await pool.acquire();
            if (slot === -1) return "";
            try {
              const epicBase =
                settings.epicBaseBranch || (await this.gitManager.getCurrentBranch());
              const worktreeBase = this.resolveWorktreeBase(settings, epicBase);
              try {
                await this.gitManager.createWorktree(slot, worktreeBase);
              } catch {
                // worktree creation is best-effort; continue even if it fails
              }
              return await this.llmCaller.call(
                prompt,
                settings.planModel,
                this.repoRoot,
                this.buildLlmCallOpts(settings, "plan", {
                  containerIndex: slot,
                  worktreeCwd: GitManager.worktreeContainerCwd(slot),
                }),
              );
            } finally {
              pool.release(slot);
            }
          });
          const subResults = await Promise.all(subJobs);
          totalLLMCalls += subResults.filter(Boolean).length;
          for (const subOutput of subResults) {
            if (!subOutput) continue;
            const subTasks = parseJsonTaskList(subOutput);
            if (subTasks.length > 0) {
              await this.taskManager.syncBacklogTasks(subTasks);
              this.cb.onLog(
                `[system] Plan parallel: merged ${subTasks.length} task(s) from research sub-job`,
              );
            }
          }
        }
      }

      // Re-read task-status.json and always pick the first backlog task.
      const statusData = await this.taskManager.readStatus();
      const taskEntry = statusData.tasks.find((t) => t.status === "backlog");

      if (!taskEntry) {
        throw new Error(
          "Plan synced tasks but no backlog item was found — stopping to avoid a replan loop.",
        );
      }

      // Pause after first planning phase if configured
      if (iteration === 1 && settings.pauseAfterPlan) {
        this.cb.onLog("[system] Paused after planning. Review the backlog and click Start to resume.");
        break;
      }

      // --- Parallel dev/QA (when pool > 1 and parallel tasks enabled) ---
      if (this.dockerPool && settings.dockerParallelTasks && (settings.dockerPoolSize ?? 1) > 1) {
        const allBacklog = statusData.tasks.filter((t) => t.status === "backlog");
        this.cb.onLog(
          `[system] Parallel dispatch: ${allBacklog.length} backlog task(s), pool ${settings.dockerPoolSize}.`,
        );

        const inFlight: Promise<void>[] = [];
        for (const bt of allBacklog) {
          const pool = this.dockerPool;
          if (!pool) break;
          const slot = await pool.acquire();
          if (slot === -1) break; // pool was stopped

          const taskId = bt.id;
          const taskTitle = bt.title;
          const taskContent = `## Task: ${bt.title}\n\n${bt.description}`;
          const worktreeCwd = GitManager.worktreeContainerCwd(slot);

          // Create worktree for the slot (idempotent).
          const epicBase = settings.epicBaseBranch || (await this.gitManager.getCurrentBranch());
          const worktreeBase = this.resolveWorktreeBase(settings, epicBase);
          try {
            await this.gitManager.createWorktree(slot, worktreeBase);
          } catch (err) {
            this.cb.onLog(`[system] Warning: could not create worktree for slot ${slot}: ${err}`);
          }

          await this.withTaskLock(() =>
            this.taskManager.setTaskStatus(taskId, "inProgress", totalLLMCalls, settings.maxLLMCalls),
          );
          await this.withTaskLock(() =>
            this.taskManager.setNextTaskContent(taskId, taskContent),
          );

          const slotOpts = { containerIndex: slot, worktreeCwd };
          const p = this.runDevQALoop(taskId, taskTitle, taskContent, totalLLMCalls, false, activeRunId, slotOpts)
            .then(async (r) => {
              totalLLMCalls = r.totalLLMCalls;
              tasksSincePlan++;
              await this.mergeSlotWorkBack({
                settings,
                slot,
                worktreeBase,
                epicBase,
                taskId,
                taskTitle,
                totalLLMCalls,
                maxLLMCalls: settings.maxLLMCalls,
              });
            })
            .finally(() => pool.release(slot));

          inFlight.push(p);
        }

        await this.logKanbanInFlight();
        await Promise.all(inFlight);
        continue;
      }

      // --- Sequential dev + QA (default path) ---
      const effectiveTaskId = taskEntry.id;
      const title = taskEntry.title;
      const effectiveTaskContent = `## Task: ${taskEntry.title}\n\n${taskEntry.description}`;

      await this.taskManager.setTaskStatus(
        effectiveTaskId,
        "inProgress",
        totalLLMCalls,
        settings.maxLLMCalls,
      );
      await this.taskManager.setNextTaskContent(effectiveTaskId, effectiveTaskContent);

      // --- Dev + QA loop ---
      const devResult = await this.runDevQALoop(
        effectiveTaskId,
        title,
        effectiveTaskContent,
        totalLLMCalls,
        false,
        activeRunId,
      );
      totalLLMCalls = devResult.totalLLMCalls;
      tasksSincePlan++;
    }
  }

  private async runDevQALoop(
    effectiveTaskId: number,
    title: string,
    nextTaskContent: string,
    totalLLMCalls: number,
    startAtQa = false,
    activeRunId = "",
    slotOpts?: { containerIndex?: number; worktreeCwd?: string },
  ): Promise<{ totalLLMCalls: number }> {
    let feedback = "";
    // Seed from persisted count so resume/re-entry does not reset the badge to 1.
    const existingStatus = await this.taskManager.readStatus();
    const saved =
      existingStatus.tasks.find((t) => t.id === effectiveTaskId)?.devIterations ?? 0;
    if (startAtQa) {
      // Resuming interrupted QA — preserve any existing feedback so the QA
      // loop can continue from where it left off rather than starting fresh.
      if (existingStatus.feedback.taskId === effectiveTaskId) {
        feedback = existingStatus.feedback.content;
      }
    } else {
      await this.taskManager.setFeedbackContent(effectiveTaskId, "");
    }
    // Mid-QA resume: stored value is the current cycle. Mid-dev resume after a
    // failed QA: board still has that completed cycle N, next Dev is N+1.
    // Fresh tasks (saved === 0) start at 1.
    let devIteration = startAtQa
      ? Math.max(1, saved)
      : Math.max(1, saved === 0 ? 1 : saved + 1);

    while (this.running && !feedback.includes("<status>verified</status>")) {
      const s = await this.settingsManager.read();
      if (totalLLMCalls >= s.maxLLMCalls) break;

      this.cb.onLog(
        `[ralph] Dev iteration #${devIteration} for task #${effectiveTaskId}: ${title}`
      );

      if (!startAtQa) {
        // Dev phase
        const devPrompt = await this.buildPrompt("dev-prompt.md", s, { task: nextTaskContent, feedback });
        this.cb.onLog(`[dev] Running dev agent...`);
        const devStart = Date.now();
        let devOutput: string;
        try {
          devOutput = await this.llmCaller.call(
            devPrompt,
            s.devModel,
            this.repoRoot,
            this.buildLlmCallOpts(s, "dev", slotOpts),
          );
        } catch (err) {
          throw new Error(`Dev phase failed: ${err}`);
        }
        totalLLMCalls++;
        this.cb.onLog(`[dev] Dev agent finished in ${this.elapsed(devStart)}`);

        if (
          !copilotAgentUsesJsonlLog(s.agentBackend, s.copilotOutputFormat)
        ) {
          const summary = devOutput.slice(0, 200).replace(/\n/g, " ");
          this.cb.onLog(`[dev] ${summary}${devOutput.length > 200 ? "..." : ""}`);
        }

        if (devOutput.includes("<status>blocked</status>")) {
          const blockedInfo = parseBlockedInfo(devOutput);
          const capturedAt = new Date().toISOString();
          await this.withTaskLock(() =>
            this.taskManager.setTaskStatus(
              effectiveTaskId,
              "blocked",
              totalLLMCalls,
              s.maxLLMCalls,
              "",
              "",
              devIteration,
              {
                summary: blockedInfo.summary,
                impact: blockedInfo.impact,
                nextStep: blockedInfo.nextStep,
                needs: blockedInfo.needs,
                capturedAt,
              },
              activeRunId
            ),
          );
          this.cb.onLog(
            `Task #${effectiveTaskId} BLOCKED in iteration #${devIteration}`
          );
          break;
        }

        // Respect limits between dev and QA calls.
        if (totalLLMCalls >= s.maxLLMCalls) {
          this.cb.onLog(
            `[ralph] Max LLM calls reached (${totalLLMCalls}/${s.maxLLMCalls})`
          );
          break;
        }
      }
      startAtQa = false;

      // QA phase
      await this.withTaskLock(() =>
        this.taskManager.setTaskStatus(
          effectiveTaskId,
          "inQa",
          totalLLMCalls,
          s.maxLLMCalls,
          "",
          "",
          devIteration,
          undefined,
          activeRunId
        ),
      );

      const qaPrompt = await this.buildPrompt("qa-prompt.md", s, { task: nextTaskContent });
      this.cb.onLog(`[qa] Running QA agent...`);
      const qaStart = Date.now();
      try {
        feedback = await this.llmCaller.call(
          qaPrompt,
          s.qaModel,
          this.repoRoot,
          this.buildLlmCallOpts(s, "qa", slotOpts),
        );
      } catch (err) {
        throw new Error(`QA phase failed: ${err}`);
      }
      totalLLMCalls++;
      this.cb.onLog(`[qa] QA agent finished in ${this.elapsed(qaStart)}`);
      await this.withTaskLock(() =>
        this.taskManager.setFeedbackContent(effectiveTaskId, feedback),
      );

      if (feedback.includes("<status>verified</status>")) {
        await this.withTaskLock(() =>
          this.taskManager.setTaskStatus(
            effectiveTaskId,
            "done",
            totalLLMCalls,
            s.maxLLMCalls,
            "",
            "",
            devIteration,
            undefined,
            activeRunId
          ),
        );
        this.cb.onLog(`Task #${effectiveTaskId} verified!`);
        await this.autoCommitTask(effectiveTaskId, title, slotOpts?.worktreeCwd);
      } else {
        await this.withTaskLock(() =>
          this.taskManager.setTaskStatus(
            effectiveTaskId,
            "inProgress",
            totalLLMCalls,
            s.maxLLMCalls,
            "",
            "",
            devIteration,
            undefined,
            activeRunId
          ),
        );
        if (
          !copilotAgentUsesJsonlLog(s.agentBackend, s.copilotOutputFormat)
        ) {
          const fbSummary = feedback.slice(0, 120).replace(/\n/g, " ");
          this.cb.onLog(`[qa] Feedback: ${fbSummary}...`);
        }
      }

      devIteration++;
      this.cb.onLog(`Total LLM calls: ${totalLLMCalls}/${s.maxLLMCalls}`);
    }

    return { totalLLMCalls };
  }

  private async autoCommitTask(taskNum: number, title: string, worktreeCwd?: string): Promise<void> {
    const settings = await this.settingsManager.read();
    if (!settings.autoCommit) return;

    try {
      let hostCwd: string | undefined = undefined;
      if (worktreeCwd) {
        if (worktreeCwd.startsWith("/workspace")) {
          // Map container-side /workspace path to host repoRoot path
          hostCwd = path.join(this.repoRoot, worktreeCwd.replace(/^\/workspace\/?/, ""));
        } else {
          hostCwd = worktreeCwd;
        }
      }
      await this.gitManager.autoCommit(taskNum, title, hostCwd);
      this.cb.onLog(`[ralph] Committed: Task #${taskNum} - ${title}`);
    } catch (err) {
      this.cb.onLog(`[ralph] Auto-commit failed: ${err}`);
    }
  }

  async readSettings(): Promise<Settings> {
    return this.settingsManager.read();
  }

  async writeSettings(settings: Settings): Promise<void> {
    return this.settingsManager.write(settings);
  }

  async resolveBlocker(taskId: number): Promise<void> {
    const status = await this.taskManager.readStatus();
    await this.taskManager.resolveBlocker(taskId, status.totalLLMCalls, status.maxLLMCalls);
  }

  async readStatusFile(): Promise<StatusData> {
    return this.taskManager.readStatus();
  }

  async readRalphFile(name: string): Promise<string> {
    return this.fileManager.read(name);
  }

  async writeRalphFile(name: string, content: string): Promise<void> {
    return this.fileManager.write(name, content);
  }

  async resetPrompt(name: string): Promise<string> {
    if (!isPromptFile(name)) {
      throw new Error(`Invalid prompt name: ${name}`);
    }
    const content = DEFAULT_PROMPTS[name];
    await this.fileManager.write(name, content);
    return content;
  }

  async isEpicConfigured(): Promise<boolean> {
    try {
      const epic = await this.readEpic();
      const normalized = epic.replace(/\r\n/g, "\n").trim();
      return normalized.length > 0 && normalized !== DEFAULT_EPIC_NORMALIZED;
    } catch {
      return false;
    }
  }

  private async buildPrompt(
    templateName: string,
    settings: Settings,
    options?: { task?: string; feedback?: string }
  ): Promise<string> {
    const SEP = "\n---\n";
    const parts: string[] = [];

    // Requirements
    const reqFile = await this.checkRequirements();
    if (reqFile) {
      try {
        const reqContent = await readFile(path.join(this.repoRoot, reqFile), "utf-8");
        parts.push("Project Overview:\n" + reqContent);
      } catch { /* not readable — skip */ }
    }

    // Epic
    const epicContent = await this.readEpic();
    if (epicContent) parts.push("Current Epic:\n" + epicContent);

    // Task
    if (options?.task) parts.push("Current Task:\n" + options.task);

    // QA feedback
    if (options?.feedback) parts.push("QA Feedback:\n" + options.feedback);

    // Prompt template (already has its own heading)
    parts.push(await this.fileManager.read(templateName));

    if (
      templateName === "plan-prompt.md" &&
      settings.useDocker &&
      settings.dockerParallelTasks &&
      (settings.dockerPoolSize ?? 1) > 1
    ) {
      const poolSize = settings.dockerPoolSize ?? 1;
      const minBacklog = settings.minBacklogSize ?? 3;
      parts.push(
        `## Parallel Docker pool\n\n` +
        `Ralph runs up to ${poolSize} backlog tasks concurrently in separate Docker containers. ` +
        `When work remains, emit at least ${minBacklog} independent, non-overlapping backlog tasks in your JSON array ` +
        `(ideally up to ${poolSize} tasks that can run in parallel without file conflicts). ` +
        `A single backlog task uses only one container; multiple tasks are required to use the full pool.`,
      );
    }

    return parts.join(SEP);
  }

  private resolveWorktreeBase(settings: Settings, epicBase: string): string {
    if (mergesPerTaskToEpicBase(settings)) {
      return epicBase;
    }
    return settings.dockerWorkBranch || epicBase;
  }

  private resolveSlotMergeTarget(settings: Settings, epicBase: string): string {
    if (mergesPerTaskToEpicBase(settings)) {
      return epicBase;
    }
    return settings.dockerWorkBranch || epicBase;
  }

  private async mergeSlotWorkBack(args: {
    settings: Settings;
    slot: number;
    worktreeBase: string;
    epicBase: string;
    taskId: number;
    taskTitle: string;
    totalLLMCalls: number;
    maxLLMCalls: number;
  }): Promise<void> {
    const { settings, slot, worktreeBase, epicBase, taskId, taskTitle, totalLLMCalls, maxLLMCalls } =
      args;
    const mergeTarget = this.resolveSlotMergeTarget(settings, epicBase);
    const perTaskToEpicBase = mergesPerTaskToEpicBase(settings);

    if (perTaskToEpicBase && this.epicBaseMergePaused) {
      this.cb.onLog(
        `[system] Skipping merge for slot ${slot} (task #${taskId}): epic base merge paused after a prior conflict.`,
      );
      await this.blockTaskForMergeConflict(taskId, taskTitle, totalLLMCalls, maxLLMCalls, slot, mergeTarget, []);
      return;
    }

    let result: { ok: boolean; conflicts?: string[] };
    try {
      result = await this.withTaskLock(() =>
        this.gitManager.mergeWorktreeBranch(slot, worktreeBase, mergeTarget),
      );
    } catch (err) {
      this.cb.onLog(
        `[system] Warning: merge-back for slot ${slot} failed: ${err}. Resolve manually.`,
      );
      if (perTaskToEpicBase) {
        this.epicBaseMergePaused = true;
        await this.blockTaskForMergeConflict(taskId, taskTitle, totalLLMCalls, maxLLMCalls, slot, mergeTarget, []);
      }
      return;
    }

    if (result.ok) {
      const targetLabel = perTaskToEpicBase ? "epic base" : "work branch";
      this.cb.onLog(
        `[system] Merged slot ${slot} into ${targetLabel}: ${worktreeBase}-slot-${slot} -> ${mergeTarget}`,
      );
      return;
    }

    const conflictList = (result.conflicts ?? []).join(", ") || "(unknown)";
    this.cb.onLog(
      `[system] Merge conflict for slot ${slot} into ${mergeTarget}. Conflicting files: ${conflictList}`,
    );

    if (perTaskToEpicBase) {
      this.epicBaseMergePaused = true;
      await this.blockTaskForMergeConflict(
        taskId,
        taskTitle,
        totalLLMCalls,
        maxLLMCalls,
        slot,
        mergeTarget,
        result.conflicts ?? [],
      );
    }
  }

  private async blockTaskForMergeConflict(
    taskId: number,
    taskTitle: string,
    totalLLMCalls: number,
    maxLLMCalls: number,
    slot: number,
    mergeTarget: string,
    conflicts: string[],
  ): Promise<void> {
    const conflictDetail =
      conflicts.length > 0 ? ` Files: ${conflicts.join(", ")}.` : "";
    await this.withTaskLock(() =>
      this.taskManager.setTaskStatus(
        taskId,
        "blocked",
        totalLLMCalls,
        maxLLMCalls,
        taskTitle,
        "",
        0,
        {
          summary: `Git merge conflict merging slot ${slot} into ${mergeTarget}`,
          impact: `Task #${taskId} work could not be merged into the epic base branch.${conflictDetail}`,
          nextStep:
            "Resolve merge conflicts in the repository (complete or abort the merge), then restart the loop or mark the task resolved.",
          needs: "Manual git conflict resolution",
          capturedAt: new Date().toISOString(),
        },
      ),
    );
    this.cb.onLog(`[system] Task #${taskId} blocked due to merge conflict. Further epic-base merges are paused.`);
  }

  private async autoMergeOnFinish(runId: number): Promise<void> {
    // Skip if a stop was requested for this run
    if (this.stopRequestedRunId === runId || runId !== this.runGeneration) {
      return;
    }
    const settings = await this.settingsManager.read();
    const { useDocker, dockerAutoMergeEpicWork, epicBaseBranch, dockerWorkBranch } = settings;
    if (
      !useDocker ||
      !usesWorkBranchStaging(settings) ||
      !dockerAutoMergeEpicWork ||
      !epicBaseBranch ||
      !dockerWorkBranch ||
      epicBaseBranch === dockerWorkBranch
    ) {
      return;
    }
    try {
      await this.gitManager.createOrCheckoutBranch(epicBaseBranch, epicBaseBranch);
      const result = await this.gitManager.mergeWorkBranch(dockerWorkBranch, "no-ff");
      if (result.ok) {
        this.cb.onLog(`[system] Merged work branch into epic base: ${dockerWorkBranch} -> ${epicBaseBranch}`);
      } else {
        const conflictList = (result.conflicts ?? []).join(", ") || "(unknown)";
        this.cb.onLog(
          `[system] Auto-merge conflicts — resolve manually and use Merge work into epic branch. Conflicting files: ${conflictList}`,
        );
      }
    } catch (err) {
      this.cb.onLog(`[system] Auto-merge failed: ${String(err)}`);
    }
  }

  private finishRun(runId: number, err?: Error): void {
    const wasStopped = this.stopRequestedRunId === runId;
    if (runId !== this.runGeneration) {
      return;
    }

    this.running = false;
    releaseRepoLoopLock(this.repoRoot, this.loopOwnerId);

    if (wasStopped) {
      return;
    }

    if (err) {
      this.cb.onLoopStatus("error", err.message);
      this.cb.onLog(`[ralph] Loop error: ${err.message}`);
      return;
    }

    this.cb.onLoopStatus("idle", null);
    this.cb.onLog("[ralph] Ralph loop finished");
  }

  private async waitForIdle(): Promise<void> {
    if (!this.activeRunPromise) {
      return;
    }

    try {
      await this.activeRunPromise;
    } catch {
      // start/restart should be able to continue after a failed or cancelled run
    }
  }
}

// --- Re-export types and parsing helpers for backward compatibility ---

export type { TaskEntry, StatusData } from "./task-manager.js";
export type { Settings } from "./settings-manager.js";
export {
  parseTaskId,
  parseTaskTitle,
  parseTaskDescription,
  parseRemainingTasks,
  parseJsonTaskList,
} from "./parse-output.js";
