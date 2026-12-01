import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export const FEEDBACK_CATEGORIES = [
	"tool_friction",
	"slow_loop",
	"env_infra",
	"docs_skill_gap",
	"harness_bug",
] as const;

export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];
export type FeedbackSeverity = "low" | "med" | "high";
export type FeedbackSource = "agent" | "user" | "auto";

export interface FeedbackRecord {
	id: string;
	ts: string;
	source: FeedbackSource;
	category: FeedbackCategory;
	severity: FeedbackSeverity;
	summary: string;
	evidence?: string;
	suggestion?: string;
	sessionId?: string;
	sessionFile?: string;
	project: string;
	branch?: string;
	model?: string;
	agent: string;
	meta?: Record<string, unknown>;
}

export interface ReadFeedbackOptions {
	days?: number;
	project?: string;
	source?: FeedbackSource;
	filePath?: string;
	nowMs?: number;
}

export interface RetroOptions {
	days: number;
	allProjects: boolean;
	deep: boolean;
	source?: FeedbackSource;
}

export const CATEGORY_ALIASES: Record<string, FeedbackCategory> = {
	tool: "tool_friction",
	tool_friction: "tool_friction",
	slow: "slow_loop",
	slow_loop: "slow_loop",
	perf: "slow_loop",
	env: "env_infra",
	infra: "env_infra",
	env_infra: "env_infra",
	docs: "docs_skill_gap",
	skill: "docs_skill_gap",
	docs_skill_gap: "docs_skill_gap",
	bug: "harness_bug",
	harness: "harness_bug",
	harness_bug: "harness_bug",
};

export function getFeedbackFilePath(): string {
	const override = process.env.OMP_FEEDBACK_FILE?.trim();
	if (override) return override;
	return path.join(os.homedir(), ".omp", "feedback", "feedback.jsonl");
}

export function makeFeedbackId(nowMs = Date.now()): string {
	const tsPart = nowMs.toString(36).slice(-5);
	const randPart = randomBytes(2).toString("hex");
	return `fb_${tsPart}${randPart}`;
}

export function cleanText(input: string | undefined, maxLen: number): string | undefined {
	if (!input) return undefined;
	const trimmed = input.replace(/\r\n/g, "\n").trim();
	if (!trimmed) return undefined;
	return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

export function cleanOneLine(input: string, maxLen = 240): string {
	const single = input.replace(/\s+/g, " ").trim();
	return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
}

export function normalizeDedupeKey(category: FeedbackCategory, summary: string): string {
	const norm = summary
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim()
		.slice(0, 80);
	return `${category}:${norm}`;
}

function normalizeProjectPath(project: string): string {
	const stripped = project.replace(/[\\/]+$/, "");
	return stripped || project;
}

export async function appendFeedback(
	record: FeedbackRecord,
	filePath = getFeedbackFilePath(),
): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.appendFile(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

export async function readFeedback(options: ReadFeedbackOptions = {}): Promise<FeedbackRecord[]> {
	const filePath = options.filePath ?? getFeedbackFilePath();
	let raw: string;
	try {
		raw = await fs.readFile(filePath, "utf8");
	} catch (err) {
		if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") return [];
		throw err;
	}

	const nowMs = options.nowMs ?? Date.now();
	const cutoffMs =
		typeof options.days === "number" && options.days > 0
			? nowMs - options.days * 24 * 60 * 60 * 1000
			: undefined;
	const targetProject = options.project ? normalizeProjectPath(options.project) : undefined;

	const results: FeedbackRecord[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object") continue;
		const rec = parsed as FeedbackRecord;
		if (!rec.ts || !rec.summary || !rec.category) continue;
		if (cutoffMs !== undefined) {
			const tsMs = Date.parse(rec.ts);
			if (Number.isNaN(tsMs) || tsMs < cutoffMs) continue;
		}
		if (targetProject && normalizeProjectPath(rec.project ?? "") !== targetProject) continue;
		if (options.source && rec.source !== options.source) continue;
		results.push(rec);
	}

	return results.sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0));
}

export function parseManualFeedbackArgs(rawArgs: string): {
	category: FeedbackCategory;
	severity: FeedbackSeverity;
	summary: string;
} | null {
	const trimmed = rawArgs.trim();
	if (!trimmed) return null;

	let category: FeedbackCategory = "tool_friction";
	let severity: FeedbackSeverity = "med";
	let categorySet = false;
	const tokens = trimmed.split(/\s+/);
	let idx = 0;

	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		const lower = tok.toLowerCase();
		if (lower === "--high" || lower === "!high") {
			severity = "high";
			idx++;
			continue;
		}
		if (lower === "--low" || lower === "!low") {
			severity = "low";
			idx++;
			continue;
		}
		if (lower === "--med" || lower === "!med") {
			severity = "med";
			idx++;
			continue;
		}
		const catMatch = lower.match(/^(?:--cat=|#)?([a-z_]+):?$/);
		if (!categorySet && catMatch && CATEGORY_ALIASES[catMatch[1]!]) {
			category = CATEGORY_ALIASES[catMatch[1]!]!;
			categorySet = true;
			idx++;
			continue;
		}
		break;
	}

	const summary = tokens.slice(idx).join(" ").trim();
	if (!summary) return null;
	return { category, severity, summary: cleanOneLine(summary) };
}

export function parseRetroArgs(rawArgs: string): RetroOptions {
	const opts: RetroOptions = {
		days: 7,
		allProjects: false,
		deep: false,
	};

	const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
	for (let i = 0; i < tokens.length; i++) {
		const lower = tokens[i]!.toLowerCase();
		if (lower === "--all" || lower === "all" || lower === "-a") {
			opts.allProjects = true;
			continue;
		}
		if (lower === "--deep" || lower === "deep" || lower === "-d") {
			opts.deep = true;
			continue;
		}
		if (lower === "--source" && i + 1 < tokens.length) {
			const next = tokens[i + 1]!.toLowerCase();
			if (next === "agent" || next === "user" || next === "auto") {
				opts.source = next;
				i++;
			}
			continue;
		}
		const srcMatch = lower.match(/^--source=(agent|user|auto)$/);
		if (srcMatch) {
			opts.source = srcMatch[1] as FeedbackSource;
			continue;
		}
		if (lower === "--days" && i + 1 < tokens.length) {
			const nextMatch = tokens[i + 1]!.toLowerCase().match(/^(\d+)d?$/);
			if (nextMatch) {
				const n = Number.parseInt(nextMatch[1]!, 10);
				if (Number.isFinite(n) && n > 0) opts.days = Math.min(n, 365);
				i++;
			}
			continue;
		}
		const daysMatch = lower.match(/^(?:--days=)?(\d+)d?$/);
		if (daysMatch) {
			const n = Number.parseInt(daysMatch[1]!, 10);
			if (Number.isFinite(n) && n > 0) opts.days = Math.min(n, 365);
		}
	}

	return opts;
}

interface GroupedItem {
	key: string;
	category: FeedbackCategory;
	source: FeedbackSource;
	severity: FeedbackSeverity;
	count: number;
	latestTs: string;
	summary: string;
	evidence?: string;
	suggestion?: string;
	projects: Set<string>;
	sessions: Set<string>;
}

const SEVERITY_RANK: Record<FeedbackSeverity, number> = { high: 3, med: 2, low: 1 };

function groupRecords(records: FeedbackRecord[]): GroupedItem[] {
	const map = new Map<string, GroupedItem>();
	for (const rec of records) {
		const key = `${rec.source}:${normalizeDedupeKey(rec.category, rec.summary)}`;
		const existing = map.get(key);
		if (!existing) {
			map.set(key, {
				key,
				category: rec.category,
				source: rec.source,
				severity: rec.severity,
				count: 1,
				latestTs: rec.ts,
				summary: rec.summary,
				evidence: rec.evidence,
				suggestion: rec.suggestion,
				projects: new Set([path.basename(rec.project) || rec.project]),
				sessions: new Set(rec.sessionId ? [rec.sessionId.slice(0, 8)] : []),
			});
		} else {
			existing.count += 1;
			if (SEVERITY_RANK[rec.severity] > SEVERITY_RANK[existing.severity]) {
				existing.severity = rec.severity;
			}
			if (rec.ts > existing.latestTs) {
				existing.latestTs = rec.ts;
				if (rec.evidence) existing.evidence = rec.evidence;
				if (rec.suggestion) existing.suggestion = rec.suggestion;
			}
			existing.projects.add(path.basename(rec.project) || rec.project);
			if (rec.sessionId) existing.sessions.add(rec.sessionId.slice(0, 8));
		}
	}

	return [...map.values()].sort(
		(a, b) =>
			b.count - a.count ||
			SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
			b.latestTs.localeCompare(a.latestTs),
	);
}

export function formatDeterministicRetro(
	records: FeedbackRecord[],
	opts: {
		days: number;
		scopeLabel: string;
		allProjects?: boolean;
		fellBackToAll?: boolean;
		filePath: string;
	},
): string {
	const lines: string[] = [];
	lines.push(`# Harness Retro — last ${opts.days}d (${opts.scopeLabel})`);
	if (opts.fellBackToAll) {
		lines.push(`_No entries for current project in this window; showing all projects instead._`);
	}

	if (records.length === 0) {
		lines.push("");
		lines.push(`No feedback entries logged in \`${opts.filePath}\` for the last ${opts.days} day(s).`);
		lines.push("");
		lines.push("- Agents can call `harness_feedback` when they hit tooling/env/doc friction.");
		lines.push("- You can log a note anytime with `/feedback <note>` (or `/feedback slow <note>`).");
		lines.push("- Run `/retro --deep` to analyze recent session archives even without logged entries.");
		return lines.join("\n");
	}

	const bySource = { agent: 0, user: 0, auto: 0 };
	const byCat = new Map<FeedbackCategory, { total: number; high: number; agent: number; user: number; auto: number }>();
	for (const c of FEEDBACK_CATEGORIES) {
		byCat.set(c, { total: 0, high: 0, agent: 0, user: 0, auto: 0 });
	}
	const sessions = new Set<string>();
	const projects = new Set<string>();

	for (const rec of records) {
		bySource[rec.source] = (bySource[rec.source] ?? 0) + 1;
		const bucket = byCat.get(rec.category) ?? { total: 0, high: 0, agent: 0, user: 0, auto: 0 };
		bucket.total += 1;
		if (rec.severity === "high") bucket.high += 1;
		bucket[rec.source] += 1;
		byCat.set(rec.category, bucket);
		if (rec.sessionId) sessions.add(rec.sessionId);
		projects.add(path.basename(rec.project) || rec.project);
	}

	lines.push("");
	lines.push(
		`**${records.length} entries** across **${sessions.size} session(s)** and **${projects.size} project(s)** — ` +
			`agent: **${bySource.agent}**, user: **${bySource.user}**, auto: **${bySource.auto}**`,
	);

	lines.push("");
	lines.push("| Category | Total | High | Agent | User | Auto |");
	lines.push("|---|---:|---:|---:|---:|---:|");
	for (const c of FEEDBACK_CATEGORIES) {
		const b = byCat.get(c)!;
		if (b.total === 0) continue;
		lines.push(`| \`${c}\` | ${b.total} | ${b.high} | ${b.agent} | ${b.user} | ${b.auto} |`);
	}

	const renderSection = (title: string, items: GroupedItem[], limit: number) => {
		if (items.length === 0) return;
		lines.push("");
		lines.push(`## ${title}`);
		for (const item of items.slice(0, limit)) {
			const countTag = item.count > 1 ? ` **×${item.count}**` : "";
			const projTag = item.projects.size > 0 ? ` _(${[...item.projects].slice(0, 3).join(", ")})_` : "";
			const sessTag = item.sessions.size > 0 ? ` \`[${[...item.sessions].slice(0, 3).join(",")}]\`` : "";
			lines.push(`- **[${item.severity}] \`${item.category}\`**${countTag}: ${item.summary}${projTag}${sessTag}`);
			if (item.evidence) {
				lines.push(`  - Evidence: ${cleanOneLine(item.evidence, 180)}`);
			}
			if (item.suggestion) {
				lines.push(`  - Suggestion: ${cleanOneLine(item.suggestion, 180)}`);
			}
		}
		if (items.length > limit) {
			lines.push(`- _…and ${items.length - limit} more grouped item(s)_`);
		}
	};

	const grouped = groupRecords(records);
	renderSection("User-flagged (`/feedback`)", grouped.filter(g => g.source === "user"), 10);
	renderSection("Agent-flagged (`harness_feedback`)", grouped.filter(g => g.source === "agent"), 12);
	renderSection("Auto-detected anomalies", grouped.filter(g => g.source === "auto"), 10);

	lines.push("");
	lines.push(
		`_Log: \`${opts.filePath}\` · Run \`/retro ${opts.days}${opts.allProjects ? " --all" : ""} --deep\` for AI root-cause clustering and proposed fixes._`,
	);

	return lines.join("\n");
}

export function buildDeepRetroPrompt(
	records: FeedbackRecord[],
	deterministicSummary: string,
	opts: { days: number; allProjects: boolean; project: string; filePath: string },
): string {
	const recentSample = records.slice(0, 80).map(r => ({
		ts: r.ts,
		source: r.source,
		category: r.category,
		severity: r.severity,
		summary: r.summary,
		evidence: r.evidence,
		suggestion: r.suggestion,
		project: path.basename(r.project) || r.project,
		branch: r.branch,
		sessionId: r.sessionId?.slice(0, 8),
		model: r.model,
		agent: r.agent,
	}));

	return [
		`Run a harness & workflow retrospective over the last ${opts.days} day(s) (${opts.allProjects ? "all projects" : `project ${opts.project}`}).`,
		"",
		"## Logged feedback summary",
		deterministicSummary,
		"",
		`## Raw logged entries (newest ${recentSample.length} of ${records.length} from ${opts.filePath})`,
		"```json",
		JSON.stringify(recentSample, null, 2),
		"```",
		"",
		"## What to produce",
		`1. If helpful (especially if logged entries are sparse), cross-check recent session tool stats in eval using \`archive.stats\` / \`archive.calls\` for \`since: "${opts.days}d"\` (${opts.allProjects ? 'project: "*"' : "current project"}).`,
		"2. **Signal audit:** evaluate the `agent` (`harness_feedback`) entries — which were genuinely actionable vs noise or duplicates? Recommend any prompt/schema tweaks to improve signal.",
		"3. **Top 3–5 highest-leverage improvements** ranked by frequency × time lost, grouping duplicate reports across sessions.",
		"4. **Concrete proposed changes** (exact `AGENTS.md` / skill / hook / omp setting edits or issue drafts). **Propose only — do not apply edits or file issues until I approve.**",
	].join("\n");
}
