import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	appendFeedback,
	buildDeepRetroPrompt,
	formatDeterministicRetro,
	makeFeedbackId,
	normalizeDedupeKey,
	parseManualFeedbackArgs,
	parseRetroArgs,
	readFeedback,
	type FeedbackRecord,
} from "../src/store.ts";

const tempDirs: string[] = [];

async function makeTempFile(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-feedback-store-"));
	tempDirs.push(dir);
	return path.join(dir, "feedback.jsonl");
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

function makeRecord(overrides: Partial<FeedbackRecord> = {}): FeedbackRecord {
	return {
		id: makeFeedbackId(),
		ts: "2026-12-01T12:00:00.000Z",
		source: "agent",
		category: "tool_friction",
		severity: "med",
		summary: "Example friction entry",
		project: "/work/my-app",
		agent: "main",
		...overrides,
	};
}

describe("store persistence and filtering", () => {
	test("returns empty array when log file does not exist", async () => {
		const filePath = path.join(os.tmpdir(), `missing-${Date.now()}`, "feedback.jsonl");
		expect(await readFeedback({ filePath })).toEqual([]);
	});

	test("appends, filters by days/project/source, skips malformed lines, and sorts newest first", async () => {
		const filePath = await makeTempFile();
		const nowMs = Date.parse("2026-12-01T12:00:00.000Z");

		await appendFeedback(
			makeRecord({
				id: "fb_old",
				ts: "2026-11-10T12:00:00.000Z",
				summary: "Old entry outside 7d",
			}),
			filePath,
		);
		await appendFeedback(
			makeRecord({
				id: "fb_other_proj",
				ts: "2026-12-01T10:00:00.000Z",
				project: "/work/other-app",
				summary: "Other project",
			}),
			filePath,
		);
		await appendFeedback(
			makeRecord({
				id: "fb_older_in_window",
				ts: "2026-11-30T12:00:00.000Z",
				source: "user",
				project: "/work/my-app/",
				summary: "Older user entry",
			}),
			filePath,
		);
		await appendFeedback(
			makeRecord({
				id: "fb_newest",
				ts: "2026-12-01T11:30:00.000Z",
				source: "agent",
				project: "/work/my-app",
				summary: "Newest agent entry",
			}),
			filePath,
		);
		await fs.appendFile(filePath, "not-valid-json\n{}\n\n", "utf8");

		const projRecords = await readFeedback({
			filePath,
			days: 7,
			project: "/work/my-app",
			nowMs,
		});
		expect(projRecords.map(r => r.id)).toEqual(["fb_newest", "fb_older_in_window"]);

		const userOnly = await readFeedback({
			filePath,
			days: 7,
			source: "user",
			nowMs,
		});
		expect(userOnly.map(r => r.id)).toEqual(["fb_older_in_window"]);
	});
});

describe("parseManualFeedbackArgs", () => {
	test("parses category and severity in either order", () => {
		expect(parseManualFeedbackArgs("slow --high bun test hung")).toEqual({
			category: "slow_loop",
			severity: "high",
			summary: "bun test hung",
		});

		expect(parseManualFeedbackArgs("--high docs AGENTS.md is stale")).toEqual({
			category: "docs_skill_gap",
			severity: "high",
			summary: "AGENTS.md is stale",
		});

		expect(parseManualFeedbackArgs("!low #env: docker socket missing")).toEqual({
			category: "env_infra",
			severity: "low",
			summary: "docker socket missing",
		});
	});

	test("only consumes category alias once and returns null when summary is missing", () => {
		expect(parseManualFeedbackArgs("bug slow startup")).toEqual({
			category: "harness_bug",
			severity: "med",
			summary: "slow startup",
		});
		expect(parseManualFeedbackArgs("")).toBeNull();
		expect(parseManualFeedbackArgs("slow --high")).toBeNull();
	});
});

describe("parseRetroArgs", () => {
	test("parses days, scope, deep, and source flags", () => {
		expect(parseRetroArgs("")).toEqual({ days: 7, allProjects: false, deep: false });
		expect(parseRetroArgs("14d --all --deep --source=agent")).toEqual({
			days: 14,
			allProjects: true,
			deep: true,
			source: "agent",
		});
		expect(parseRetroArgs("--days 999 -a -d --source auto")).toEqual({
			days: 365,
			allProjects: true,
			deep: true,
			source: "auto",
		});
	});
});

describe("deterministic and deep retro formatting", () => {
	test("groups duplicate summaries, escalates severity, and keeps latest evidence", () => {
		const records = [
			makeRecord({
				id: "fb_1",
				ts: "2026-12-01T10:00:00.000Z",
				source: "agent",
				category: "docs_skill_gap",
				severity: "med",
				summary: "AGENTS.md references old script!",
				evidence: "old evidence",
				sessionId: "aaaa1111bbbb",
			}),
			makeRecord({
				id: "fb_2",
				ts: "2026-12-01T11:00:00.000Z",
				source: "agent",
				category: "docs_skill_gap",
				severity: "high",
				summary: "AGENTS.md references old script",
				evidence: "newer evidence",
				suggestion: "Update AGENTS.md",
				sessionId: "cccc2222dddd",
			}),
		];

		expect(normalizeDedupeKey("docs_skill_gap", "AGENTS.md references old script!")).toBe(
			normalizeDedupeKey("docs_skill_gap", "AGENTS.md references old script"),
		);

		const report = formatDeterministicRetro(records, {
			days: 7,
			scopeLabel: "my-app",
			filePath: "/tmp/feedback.jsonl",
		});
		expect(report).toContain("**2 entries** across **2 session(s)** and **1 project(s)**");
		expect(report).toContain("**[high] `docs_skill_gap`** **×2**");
		expect(report).toContain("Evidence: newer evidence");
		expect(report).toContain("Suggestion: Update AGENTS.md");

		const prompt = buildDeepRetroPrompt(records, report, {
			days: 7,
			allProjects: false,
			project: "/work/my-app",
			filePath: "/tmp/feedback.jsonl",
		});
		expect(prompt).toContain("Propose only — do not apply edits or file issues until I approve.");
		expect(prompt).not.toContain("Linear");
	});

	test("renders helpful empty state", () => {
		const report = formatDeterministicRetro([], {
			days: 7,
			scopeLabel: "my-app",
			filePath: "/tmp/feedback.jsonl",
		});
		expect(report).toContain("No feedback entries logged");
		expect(report).toContain("/retro --deep");
	});
});
