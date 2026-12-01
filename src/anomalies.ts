import { cleanOneLine, cleanText, type FeedbackCategory, type FeedbackSeverity } from "./store.ts";

export interface AnomalyCandidate {
	category: FeedbackCategory;
	severity: FeedbackSeverity;
	summary: string;
	evidence?: string;
	suggestion?: string;
	meta?: Record<string, unknown>;
}

export interface AnomalyDetectorOptions {
	slowThresholdMs?: number;
	thrashWindowMs?: number;
	thrashThreshold?: number;
	thrashCooldownMs?: number;
}

interface InFlightCall {
	toolName: string;
	startedAt: number;
	preview: string;
}

interface RecentError {
	at: number;
	preview: string;
	excerpt: string;
}

const SLOW_ELIGIBLE_TOOLS: Record<string, true> = { bash: true, eval: true };
const STALE_INFLIGHT_MS = 60 * 60_000;

function envNumber(name: string, fallback: number): number {
	const raw = process.env[name]?.trim();
	if (!raw) return fallback;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

function formatWindow(ms: number): string {
	if (ms >= 60_000) return `${Math.round(ms / 60_000)}m`;
	return `${Math.max(1, Math.round(ms / 1000))}s`;
}

export function extractInputPreview(toolName: string, input: unknown): string {
	if (!input || typeof input !== "object") return "";
	const obj = input as Record<string, unknown>;
	if (toolName === "bash" && typeof obj.command === "string") {
		return cleanOneLine(obj.command, 120);
	}
	if (toolName === "eval") {
		const title = typeof obj.title === "string" ? obj.title : "";
		const code = typeof obj.code === "string" ? obj.code : "";
		const lang = typeof obj.language === "string" ? `${obj.language}: ` : "";
		return cleanOneLine(`${lang}${title || code}`, 120);
	}
	if (typeof obj.path === "string") return cleanOneLine(obj.path, 120);
	if (typeof obj.input === "string") {
		const firstLine = obj.input.split("\n")[0] ?? "";
		return cleanOneLine(firstLine, 120);
	}
	return "";
}

export function extractResultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const chunk of content) {
		if (
			chunk &&
			typeof chunk === "object" &&
			"type" in chunk &&
			chunk.type === "text" &&
			"text" in chunk &&
			typeof chunk.text === "string"
		) {
			parts.push(chunk.text);
		}
	}
	return parts.join("\n");
}

/**
 * Filter out high-noise benign errors such as grep/rg/diff/cmp returning exit
 * code 1 when there are zero matches or differences.
 */
export function isBenignNoiseError(toolName: string, preview: string, errorText: string): boolean {
	if (toolName !== "bash") return false;
	const lower = errorText.toLowerCase();
	if (lower.includes("invalid option") || lower.includes("no such file") || lower.includes("command not found")) {
		return false;
	}
	const isGrepLike = /\b(?:grep|rg|egrep|fgrep|diff|cmp)\b/.test(preview);
	const isBareExit1 = /command exited with code 1\b/i.test(errorText) || errorText.trim() === "";
	return isGrepLike && isBareExit1;
}

export class AnomalyDetector {
	private readonly slowThresholdMs: number;
	private readonly thrashWindowMs: number;
	private readonly thrashThreshold: number;
	private readonly thrashCooldownMs: number;

	private readonly inFlight = new Map<string, InFlightCall>();
	private readonly recentErrors = new Map<string, RecentError[]>();
	private readonly lastThrashAt = new Map<string, number>();

	constructor(options: AnomalyDetectorOptions = {}) {
		this.slowThresholdMs = options.slowThresholdMs ?? envNumber("OMP_FEEDBACK_SLOW_MS", 30_000);
		this.thrashWindowMs = options.thrashWindowMs ?? 5 * 60_000;
		this.thrashThreshold = options.thrashThreshold ?? 3;
		this.thrashCooldownMs = options.thrashCooldownMs ?? 5 * 60_000;
	}

	reset(): void {
		this.inFlight.clear();
		this.recentErrors.clear();
		this.lastThrashAt.clear();
	}

	onToolStart(toolCallId: string, toolName: string, args: unknown, nowMs = Date.now()): void {
		if (!toolCallId || !toolName) return;
		if (this.inFlight.size > 100) {
			const cutoff = nowMs - STALE_INFLIGHT_MS;
			for (const [id, entry] of this.inFlight) {
				if (entry.startedAt < cutoff) this.inFlight.delete(id);
			}
		}
		this.inFlight.set(toolCallId, {
			toolName,
			startedAt: nowMs,
			preview: extractInputPreview(toolName, args),
		});
	}

	onToolEnd(
		toolCallId: string,
		toolName: string,
		opts: { isError?: boolean; nowMs?: number } = {},
	): AnomalyCandidate | null {
		const started = this.inFlight.get(toolCallId);
		if (!started) return null;
		this.inFlight.delete(toolCallId);

		const name = toolName || started.toolName;
		if (!SLOW_ELIGIBLE_TOOLS[name]) return null;

		const elapsedMs = (opts.nowMs ?? Date.now()) - started.startedAt;
		if (elapsedMs < this.slowThresholdMs) return null;

		const secs = (elapsedMs / 1000).toFixed(1);
		const cmdLabel = started.preview ? `: ${cleanOneLine(started.preview, 90)}` : "";
		return {
			category: "slow_loop",
			severity: elapsedMs >= 55_000 ? "high" : "med",
			summary: `Slow ${name} call (${secs}s)${cmdLabel}`,
			evidence: cleanText(
				`${name} took ${secs}s${opts.isError ? " (errored)" : ""}${started.preview ? `\nInput: ${started.preview}` : ""}`,
				500,
			),
			meta: {
				kind: "slow_tool",
				toolName: name,
				durationMs: elapsedMs,
				isError: Boolean(opts.isError),
			},
		};
	}

	onToolResult(
		toolCallId: string,
		toolName: string,
		opts: {
			input?: unknown;
			content?: unknown;
			isError?: boolean;
			nowMs?: number;
		},
	): AnomalyCandidate[] {
		const nowMs = opts.nowMs ?? Date.now();
		const anomalies: AnomalyCandidate[] = [];

		// Fallback slow check in case tool_result fires before tool_execution_end
		const inFlight = this.inFlight.get(toolCallId);
		const preview = inFlight?.preview || extractInputPreview(toolName, opts.input);
		if (inFlight) {
			const slow = this.onToolEnd(toolCallId, toolName, { isError: opts.isError, nowMs });
			if (slow) anomalies.push(slow);
		}
		if (opts.isError && toolName !== "harness_feedback") {
			const errorText = extractResultText(opts.content);
			if (!isBenignNoiseError(toolName, preview, errorText)) {
				const list = this.recentErrors.get(toolName) ?? [];
				const cutoff = nowMs - this.thrashWindowMs;
				const pruned = list.filter(e => e.at >= cutoff);
				pruned.push({
					at: nowMs,
					preview,
					excerpt: cleanOneLine(errorText, 220),
				});
				this.recentErrors.set(toolName, pruned);

				const lastReported = this.lastThrashAt.get(toolName);
				if (
					pruned.length >= this.thrashThreshold &&
					(lastReported === undefined || nowMs - lastReported >= this.thrashCooldownMs)
				) {
					this.lastThrashAt.set(toolName, nowMs);
					const recentExcerpts = pruned
						.slice(-3)
						.map(
							(e, i) =>
								`#${i + 1}${e.preview ? ` (${cleanOneLine(e.preview, 60)})` : ""}: ${e.excerpt || "(no output)"}`,
						)
						.join("\n");
					anomalies.push({
						category: "tool_friction",
						severity: pruned.length >= 5 ? "high" : "med",
						summary: `${toolName} failed ${pruned.length}x within ${formatWindow(this.thrashWindowMs)} (thrash burst)`,
						evidence: cleanText(recentExcerpts, 1000),
						meta: {
							kind: "thrash_burst",
							toolName,
							burstCount: pruned.length,
						},
					});
				}
			}
		}

		return anomalies;
	}
}

export function buildFrictionNudge(anomaly: AnomalyCandidate): string | undefined {
	const kind = anomaly.meta?.kind;
	const toolName = typeof anomaly.meta?.toolName === "string" ? anomaly.meta.toolName : "tool";
	if (kind === "thrash_burst") {
		return (
			`[harness-feedback] ${toolName} failed repeatedly. If this stems from a harness/tool bug, ` +
			`broken local env/auth, or stale/missing AGENTS.md or skill guidance (not an ordinary app bug you are fixing), ` +
			`call harness_feedback once with the root cause and a concrete fix.`
		);
	}
	if (kind === "slow_tool") {
		const ms = typeof anomaly.meta?.durationMs === "number" ? anomaly.meta.durationMs : 0;
		const secs = (ms / 1000).toFixed(1);
		return (
			`[harness-feedback] That ${toolName} call took ${secs}s. If the slowdown was unexpected or avoidable ` +
			`(slow hook, missing flag, broken cache, workflow trap), call harness_feedback once with the cause and a concrete fix.`
		);
	}
	return undefined;
}
