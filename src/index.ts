import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AnomalyDetector, buildFrictionNudge, type AnomalyCandidate } from "./anomalies.ts";
import {
	appendFeedback,
	buildDeepRetroPrompt,
	cleanOneLine,
	cleanText,
	FEEDBACK_CATEGORIES,
	formatDeterministicRetro,
	getFeedbackFilePath,
	makeFeedbackId,
	normalizeDedupeKey,
	parseManualFeedbackArgs,
	parseRetroArgs,
	readFeedback,
	type FeedbackCategory,
	type FeedbackRecord,
	type FeedbackSeverity,
	type FeedbackSource,
} from "./store.ts";

const execFileAsync = promisify(execFile);

const CUSTOM_ENTRY_TYPE = "omp-feedback";
const ACK_MESSAGE_TYPE = "omp-feedback.ack";
const RETRO_MESSAGE_TYPE = "omp-feedback.retro";

function maxAgentReportsPerSession(): number {
	const raw = process.env.OMP_FEEDBACK_MAX_PER_SESSION?.trim();
	const parsed = raw ? Number.parseInt(raw, 10) : NaN;
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 8;
}

function nudgesEnabled(): boolean {
	const raw = process.env.OMP_FEEDBACK_NUDGE?.trim().toLowerCase();
	if (!raw) return true;
	return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

function getSessionMeta(ctx: ExtensionContext): {
	sessionId?: string;
	sessionFile?: string;
	model?: string;
	agent: string;
	project: string;
} {
	const sm = ctx.sessionManager as
		| { getSessionId?: () => unknown; getSessionFile?: () => unknown }
		| undefined;
	const rawId = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
	const rawFile = typeof sm?.getSessionFile === "function" ? sm.getSessionFile() : undefined;
	const modelObj = ctx.model as { id?: string; provider?: string } | undefined;
	const model = modelObj?.id
		? modelObj.provider
			? `${modelObj.provider}/${modelObj.id}`
			: modelObj.id
		: undefined;
	const agentInfo = ctx.agent as { kind?: string; name?: string } | undefined;
	const agent = agentInfo?.kind === "sub" ? String(agentInfo.name || "subagent") : "main";

	return {
		sessionId: typeof rawId === "string" && rawId ? rawId : undefined,
		sessionFile: typeof rawFile === "string" && rawFile ? rawFile : undefined,
		model,
		agent,
		project: ctx.cwd || process.cwd(),
	};
}

async function resolveGitBranch(cwd: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
			cwd,
			timeout: 1500,
		});
		const branch = stdout.trim();
		return branch && branch !== "HEAD" ? branch : undefined;
	} catch {
		return undefined;
	}
}

export default function harnessFeedbackExtension(pi: ExtensionAPI) {
	const z = pi.zod;
	pi.setLabel("Harness Feedback");

	// Per-session state (isolated per bound factory instance, including subagents)
	const detector = new AnomalyDetector();
	const seenAgentKeys = new Set<string>();
	let agentReportCount = 0;
	let cachedBranch: { cwd: string; branch?: string; fetchedAt: number } | null = null;
	const pendingSlowNudges = new Map<string, AnomalyCandidate>();
	let lastNudgeAt: number | null = null;
	const rawNudgeCooldown = process.env.OMP_FEEDBACK_NUDGE_COOLDOWN_MS?.trim();
	const nudgeCooldownMs =
		rawNudgeCooldown && Number.isFinite(Number(rawNudgeCooldown)) && Number(rawNudgeCooldown) >= 0
			? Number(rawNudgeCooldown)
			: 3 * 60_000;

	async function getBranch(cwd: string): Promise<string | undefined> {
		const now = Date.now();
		if (cachedBranch && cachedBranch.cwd === cwd && now - cachedBranch.fetchedAt < 60_000) {
			return cachedBranch.branch;
		}
		const branch = await resolveGitBranch(cwd);
		cachedBranch = { cwd, branch, fetchedAt: now };
		return branch;
	}

	async function persistRecord(
		ctx: ExtensionContext,
		input: {
			source: FeedbackSource;
			category: FeedbackCategory;
			severity: FeedbackSeverity;
			summary: string;
			evidence?: string;
			suggestion?: string;
			meta?: Record<string, unknown>;
		},
	): Promise<FeedbackRecord> {
		const meta = getSessionMeta(ctx);
		const branch = await getBranch(meta.project);
		const record: FeedbackRecord = {
			id: makeFeedbackId(),
			ts: new Date().toISOString(),
			source: input.source,
			category: input.category,
			severity: input.severity,
			summary: cleanOneLine(input.summary, 240),
			evidence: cleanText(input.evidence, 1200),
			suggestion: cleanText(input.suggestion, 500),
			sessionId: meta.sessionId,
			sessionFile: meta.sessionFile,
			project: meta.project,
			branch,
			model: meta.model,
			agent: meta.agent,
			meta: input.meta,
		};

		try {
			await appendFeedback(record);
		} catch {
			// Never disrupt the host session on local disk errors
		}
		try {
			pi.appendEntry(CUSTOM_ENTRY_TYPE, record);
		} catch {
			// Best-effort mirror into session transcript
		}
		return record;
	}

	async function logAnomaly(ctx: ExtensionContext, candidate: AnomalyCandidate | null): Promise<void> {
		if (!candidate) return;
		await persistRecord(ctx, {
			source: "auto",
			...candidate,
		});
	}

	// 1. Agent-callable tool: harness_feedback
	pi.registerTool({
		name: "harness_feedback",
		label: "Harness Feedback",
		description:
			"Log actionable feedback about the omp harness, tools, environment, or repo docs/skills to improve future sessions. " +
			"Call ONLY for genuine friction: tool/API traps, unexpected slowdowns, broken local services/MCP/auth, stale or missing AGENTS.md/skill guidance, or workarounds you had to invent. " +
			"NEVER call for ordinary app bugs, expected test failures, or minor typos you are actively fixing.",
		parameters: z.object({
			category: z
				.enum(FEEDBACK_CATEGORIES)
				.describe("tool_friction | slow_loop | env_infra | docs_skill_gap | harness_bug"),
			severity: z
				.enum(["low", "med", "high"])
				.optional()
				.describe("Impact on session speed/correctness (default: med)"),
			summary: z
				.string()
				.min(5)
				.max(240)
				.describe("Concise one-line description of what failed or slowed you down"),
			evidence: z
				.string()
				.max(1200)
				.optional()
				.describe("Concrete evidence: command, error excerpt, file path, timing, or workaround"),
			suggestion: z
				.string()
				.max(500)
				.optional()
				.describe("Concrete fix (e.g. AGENTS.md rule, skill update, hook tweak, tool fix)"),
		}),
		async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
			const params = rawParams as {
				category: FeedbackCategory;
				severity?: FeedbackSeverity;
				summary: string;
				evidence?: string;
				suggestion?: string;
			};

			const dedupeKey = normalizeDedupeKey(params.category, params.summary);
			if (seenAgentKeys.has(dedupeKey)) {
				return {
					content: [{ type: "text", text: "Skipped duplicate harness feedback in this session." }],
					details: { skipped: "duplicate" },
				};
			}

			const cap = maxAgentReportsPerSession();
			if (agentReportCount >= cap) {
				return {
					content: [
						{
							type: "text",
							text: `Skipped harness feedback (reached per-session cap of ${cap}).`,
						},
					],
					details: { skipped: "cap", cap },
				};
			}

			seenAgentKeys.add(dedupeKey);
			agentReportCount += 1;

			const record = await persistRecord(ctx, {
				source: "agent",
				category: params.category,
				severity: params.severity ?? "med",
				summary: params.summary,
				evidence: params.evidence,
				suggestion: params.suggestion,
			});

			return {
				content: [
					{
						type: "text",
						text: `Logged harness feedback ${record.id} (${record.category}/${record.severity}).`,
					},
				],
				details: { id: record.id, category: record.category, severity: record.severity },
			};
		},
	});

	// 2. Manual user capture: /feedback [category] [--high|--low] <note>
	pi.registerCommand("feedback", {
		description:
			"Log harness/workflow feedback (usage: /feedback [tool|slow|env|docs|bug] [--high|--low] <note>)",
		handler: async (args, ctx) => {
			let raw = (args ?? "").trim();
			if (!raw && ctx.hasUI && typeof ctx.ui?.input === "function") {
				const prompted = await ctx.ui.input(
					"Harness feedback ([tool|slow|env|docs|bug] [--high] <note>):",
				);
				if (!prompted) return;
				raw = prompted.trim();
			}

			const parsed = parseManualFeedbackArgs(raw);
			if (!parsed) {
				ctx.ui?.notify?.(
					"Usage: /feedback [tool|slow|env|docs|bug] [--high|--low] <note>",
					"warning",
				);
				return;
			}

			const record = await persistRecord(ctx, {
				source: "user",
				category: parsed.category,
				severity: parsed.severity,
				summary: parsed.summary,
			});

			const msg = `Logged feedback \`${record.id}\` **[${record.severity}] \`${record.category}\`**: ${record.summary}`;
			ctx.ui?.notify?.(`Saved feedback ${record.id}`, "info");
			try {
				pi.sendMessage({
					customType: ACK_MESSAGE_TYPE,
					content: msg,
					display: true,
					excludeFromContext: true,
				});
			} catch {
				// Ignore in modes where sendMessage is unavailable
			}
		},
	});

	// 3. Retrospective command: /retro [days] [--all] [--deep] [--source=agent|user|auto]
	pi.registerCommand("retro", {
		description:
			"Review logged harness feedback (default: 7d deterministic; add --all for all projects, --deep for AI synthesis)",
		handler: async (args, ctx) => {
			const opts = parseRetroArgs(args ?? "");
			const filePath = getFeedbackFilePath();
			const project = ctx.cwd || process.cwd();

			let records = await readFeedback({
				days: opts.days,
				project: opts.allProjects ? undefined : project,
				source: opts.source,
				filePath,
			});

			let fellBackToAll = false;
			if (!opts.allProjects && records.length === 0) {
				const allRecords = await readFeedback({
					days: opts.days,
					source: opts.source,
					filePath,
				});
				if (allRecords.length > 0) {
					records = allRecords;
					fellBackToAll = true;
				}
			}

			const scopeLabel =
				opts.allProjects || fellBackToAll
					? "all projects"
					: path.basename(project) || project;

			const summary = formatDeterministicRetro(records, {
				days: opts.days,
				scopeLabel,
				allProjects: opts.allProjects || fellBackToAll,
				fellBackToAll,
				filePath,
			});

			if (!opts.deep) {
				try {
					pi.sendMessage({
						customType: RETRO_MESSAGE_TYPE,
						content: summary,
						display: true,
						excludeFromContext: true,
					});
				} catch {
					ctx.ui?.notify?.(summary.slice(0, 200), "info");
				}
				return;
			}

			const prompt = buildDeepRetroPrompt(records, summary, {
				days: opts.days,
				allProjects: opts.allProjects || fellBackToAll,
				project,
				filePath,
			});
			pi.sendUserMessage(
				prompt,
				ctx.isIdle() ? undefined : { deliverAs: "followUp" },
			);
		},
	});

	// 4. Anomaly-only passive hooks (thrash bursts, slow bash/eval, reliability signals)
	pi.on("session_start", async (_event, ctx) => {
		detector.reset();
		seenAgentKeys.clear();
		pendingSlowNudges.clear();
		agentReportCount = 0;
		lastNudgeAt = null;
		void getBranch(ctx.cwd || process.cwd());
	});

	pi.on("tool_execution_start", event => {
		const ev = event as { toolCallId?: string; toolName?: string; args?: unknown };
		if (ev.toolCallId && ev.toolName) {
			detector.onToolStart(ev.toolCallId, ev.toolName, ev.args);
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const ev = event as { toolCallId?: string; toolName?: string; isError?: boolean };
		if (!ev.toolCallId || !ev.toolName) return;
		const slow = detector.onToolEnd(ev.toolCallId, ev.toolName, { isError: ev.isError });
		if (slow) {
			if (pendingSlowNudges.size > 50) pendingSlowNudges.clear();
			pendingSlowNudges.set(ev.toolCallId, slow);
			void logAnomaly(ctx, slow);
		}
	});

	pi.on("tool_result", (event, ctx) => {
		const ev = event as {
			toolCallId?: string;
			toolName?: string;
			input?: unknown;
			content?: unknown;
			isError?: boolean;
		};
		if (!ev.toolCallId || !ev.toolName) return;

		const pendingSlow = pendingSlowNudges.get(ev.toolCallId);
		if (pendingSlow) pendingSlowNudges.delete(ev.toolCallId);

		const anomalies = detector.onToolResult(ev.toolCallId, ev.toolName, {
			input: ev.input,
			content: ev.content,
			isError: ev.isError,
		});
		for (const anomaly of anomalies) {
			void logAnomaly(ctx, anomaly);
		}

		const nudgeTarget =
			anomalies.find(a => a.meta?.kind === "thrash_burst") ??
			anomalies.find(a => a.meta?.kind === "slow_tool") ??
			pendingSlow;
		if (nudgeTarget && nudgesEnabled() && agentReportCount < maxAgentReportsPerSession()) {
			const now = Date.now();
			if (lastNudgeAt === null || now - lastNudgeAt >= nudgeCooldownMs) {
				const nudge = buildFrictionNudge(nudgeTarget);
				if (nudge) {
					lastNudgeAt = now;
					return { additionalContext: nudge };
				}
			}
		}
	});

	pi.on("retry_fallback_applied", (event, ctx) => {
		const ev = event as { from?: string; to?: string; role?: string; reason?: string };
		void logAnomaly(ctx, {
			category: "harness_bug",
			severity: "med",
			summary: `Model retry fallback (${ev.role ?? "default"}): ${ev.from ?? "?"} -> ${ev.to ?? "?"}`,
			evidence: cleanText(ev.reason, 600),
			meta: { kind: "retry_fallback", from: ev.from, to: ev.to, role: ev.role },
		});
	});

	pi.on("credential_disabled", (event, ctx) => {
		const ev = event as { provider?: string; reason?: string };
		void logAnomaly(ctx, {
			category: "env_infra",
			severity: "high",
			summary: `Credential disabled${ev.provider ? ` (${ev.provider})` : ""}`,
			evidence: cleanText(ev.reason, 600),
			meta: { kind: "credential_disabled", provider: ev.provider },
		});
	});

	pi.on("auto_compaction_end", (event, ctx) => {
		const ev = event as {
			reason?: string;
			aborted?: boolean;
			skipped?: boolean;
			errorMessage?: string;
		};
		if (ev.skipped || ev.aborted) return;
		const hasErr = Boolean(ev.errorMessage);
		void logAnomaly(ctx, {
			category: hasErr ? "harness_bug" : "slow_loop",
			severity: hasErr ? "high" : "low",
			summary: hasErr
				? `Auto-compaction failed (${ev.reason ?? "unknown"})`
				: `Auto-compaction triggered (${ev.reason ?? "threshold"})`,
			evidence: cleanText(ev.errorMessage, 600),
			meta: { kind: "auto_compaction", reason: ev.reason, errored: hasErr },
		});
	});
}
