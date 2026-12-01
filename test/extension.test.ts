import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import harnessFeedbackExtension from "../index.ts";
import { readFeedback } from "../src/store.ts";

function makeZodStub() {
	const chain = () => {
		const node: Record<string, unknown> = {};
		for (const m of ["describe", "optional", "min", "max"]) {
			node[m] = () => node;
		}
		return node;
	};
	return {
		object: () => chain(),
		enum: () => chain(),
		string: () => chain(),
	};
}

interface HarnessRig {
	tools: Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>;
	commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
	handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>;
	sentMessages: Array<Record<string, unknown>>;
	userMessages: Array<{ prompt: string; opts?: unknown }>;
	entries: Array<{ type: string; data: unknown }>;
	waitForEntries: (count: number) => Promise<void>;
	ctx: ExtensionContext;
}

function setupExtension(cwd = "/work/demo-repo"): HarnessRig {
	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const sentMessages: Array<Record<string, unknown>> = [];
	const userMessages: Array<{ prompt: string; opts?: unknown }> = [];
	const entries: Array<{ type: string; data: unknown }> = [];
	const entryWaiters: Array<{ count: number; resolve: () => void }> = [];

	const waitForEntries = (count: number): Promise<void> => {
		if (entries.length >= count) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		entryWaiters.push({ count, resolve });
		return promise;
	};

	const api = {
		zod: makeZodStub(),
		setLabel: () => {},
		registerTool: (def: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => {
			tools.set(def.name, def);
		},
		registerCommand: (
			name: string,
			def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> },
		) => {
			commands.set(name, def);
		},
		on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		appendEntry: (type: string, data: unknown) => {
			entries.push({ type, data });
			for (let i = entryWaiters.length - 1; i >= 0; i--) {
				if (entries.length >= entryWaiters[i]!.count) {
					entryWaiters[i]!.resolve();
					entryWaiters.splice(i, 1);
				}
			}
		},
		sendMessage: (msg: Record<string, unknown>) => {
			sentMessages.push(msg);
		},
		sendUserMessage: (prompt: string, opts?: unknown) => {
			userMessages.push({ prompt, opts });
		},
	} as unknown as ExtensionAPI;

	harnessFeedbackExtension(api);

	const ctx = {
		cwd,
		hasUI: false,
		isIdle: () => true,
		model: { provider: "anthropic", id: "claude-sonnet-4-6" },
		agent: { kind: "main" },
		sessionManager: {
			getSessionId: () => "sess-12345678",
			getSessionFile: () => "/tmp/session.jsonl",
		},
		ui: {
			notify: () => {},
		},
	} as unknown as ExtensionContext;

	return { tools, commands, handlers, sentMessages, userMessages, entries, waitForEntries, ctx };
}

let tempDir: string;
let feedbackFile: string;
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined) {
	if (!(key in savedEnv)) savedEnv[key] = process.env[key];
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-feedback-ext-"));
	feedbackFile = path.join(tempDir, "feedback.jsonl");
	setEnv("OMP_FEEDBACK_FILE", feedbackFile);
	setEnv("OMP_FEEDBACK_MAX_PER_SESSION", undefined);
	setEnv("OMP_FEEDBACK_NUDGE", undefined);
	setEnv("OMP_FEEDBACK_NUDGE_COOLDOWN_MS", undefined);
});

afterEach(async () => {
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
		delete savedEnv[k];
	}
	await fs.rm(tempDir, { recursive: true, force: true });
});

describe("omp-feedback extension end-to-end", () => {
	test("harness_feedback persists, deduplicates, enforces per-session cap, and resets on session_start", async () => {
		setEnv("OMP_FEEDBACK_MAX_PER_SESSION", "2");
		const rig = setupExtension();
		const tool = rig.tools.get("harness_feedback")!;

		const first = (await tool.execute(
			"t1",
			{
				category: "docs_skill_gap",
				severity: "med",
				summary: "AGENTS.md points to removed script",
				evidence: "bun run old-check -> missing",
				suggestion: "Use bun run check",
			},
			undefined,
			undefined,
			rig.ctx,
		)) as { details: Record<string, unknown> };
		expect(first.details.category).toBe("docs_skill_gap");

		const dup = (await tool.execute(
			"t2",
			{
				category: "docs_skill_gap",
				summary: "AGENTS.md points to removed script!",
			},
			undefined,
			undefined,
			rig.ctx,
		)) as { details: Record<string, unknown> };
		expect(dup.details.skipped).toBe("duplicate");

		await tool.execute(
			"t3",
			{ category: "slow_loop", summary: "Second distinct issue" },
			undefined,
			undefined,
			rig.ctx,
		);

		const capped = (await tool.execute(
			"t4",
			{ category: "env_infra", summary: "Third issue hits cap" },
			undefined,
			undefined,
			rig.ctx,
		)) as { details: Record<string, unknown> };
		expect(capped.details.skipped).toBe("cap");

		const records = await readFeedback({ filePath: feedbackFile });
		expect(records).toHaveLength(2);
		expect(rig.entries).toHaveLength(2);
		expect(rig.entries[0]?.type).toBe("omp-feedback");

		// session_start resets cap and dedupe
		for (const fn of rig.handlers.get("session_start") ?? []) {
			await fn({}, rig.ctx);
		}
		const afterReset = (await tool.execute(
			"t5",
			{ category: "docs_skill_gap", summary: "AGENTS.md points to removed script" },
			undefined,
			undefined,
			rig.ctx,
		)) as { details: Record<string, unknown> };
		expect(afterReset.details.id).toBeDefined();
	});

	test("/feedback logs user record and /retro renders deterministic + --deep output", async () => {
		const rig = setupExtension("/work/app-a");
		await rig.commands.get("feedback")!.handler("slow --high build took 90s", rig.ctx);

		const records = await readFeedback({ filePath: feedbackFile });
		expect(records).toHaveLength(1);
		expect(records[0]?.source).toBe("user");
		expect(records[0]?.category).toBe("slow_loop");
		expect(records[0]?.severity).toBe("high");
		expect(rig.sentMessages[0]?.customType).toBe("omp-feedback.ack");

		// Running /retro from a different project falls back to all projects
		const otherCtx = { ...rig.ctx, cwd: "/work/app-b" } as ExtensionContext;
		await rig.commands.get("retro")!.handler("7", otherCtx);
		const retroMsg = rig.sentMessages[1];
		expect(retroMsg?.customType).toBe("omp-feedback.retro");
		expect(String(retroMsg?.content)).toContain("showing all projects instead");
		expect(String(retroMsg?.content)).toContain("build took 90s");

		// --deep sends a user message for AI synthesis
		await rig.commands.get("retro")!.handler("7 --deep", rig.ctx);
		expect(rig.userMessages).toHaveLength(1);
		expect(rig.userMessages[0]?.prompt).toContain("Top 3–5 highest-leverage improvements");
	});

	test("passive thrash detection logs anomaly and honors OMP_FEEDBACK_NUDGE", async () => {
		setEnv("OMP_FEEDBACK_NUDGE_COOLDOWN_MS", "60000");
		const rig = setupExtension();
		const onResult = rig.handlers.get("tool_result")![0]!;

		let nudgeResult: unknown;
		for (let i = 1; i <= 3; i++) {
			nudgeResult = onResult(
				{ toolCallId: `c${i}`, toolName: "bash", input: { command: "bun test" }, content: "failed", isError: true },
				rig.ctx,
			);
		}
		const nudgeText =
			nudgeResult &&
			typeof nudgeResult === "object" &&
			"additionalContext" in nudgeResult &&
			typeof nudgeResult.additionalContext === "string"
				? nudgeResult.additionalContext
				: undefined;
		expect(nudgeText).toContain("[harness-feedback]");

		await rig.waitForEntries(1);
		const records = await readFeedback({ filePath: feedbackFile });
		expect(records.some(r => r.source === "auto" && r.category === "tool_friction")).toBe(true);

		// Disabling nudges keeps logging without returning additionalContext
		setEnv("OMP_FEEDBACK_NUDGE", "0");
		const silentRig = setupExtension();
		const silentOnResult = silentRig.handlers.get("tool_result")![0]!;
		let silentNudge: unknown;
		for (let i = 1; i <= 3; i++) {
			silentNudge = silentOnResult(
				{ toolCallId: `s${i}`, toolName: "bash", input: { command: "bun test" }, content: "failed", isError: true },
				silentRig.ctx,
			);
		}
		expect(silentNudge).toBeUndefined();
	});

	test("reliability hooks log retry fallback, credential disabled, and auto-compaction", async () => {
		const rig = setupExtension();
		rig.handlers.get("retry_fallback_applied")![0]!(
			{ from: "a", to: "b", role: "default", reason: "rate limit" },
			rig.ctx,
		);
		rig.handlers.get("credential_disabled")![0]!(
			{ provider: "openai", reason: "401 unauthorized" },
			rig.ctx,
		);
		rig.handlers.get("auto_compaction_end")![0]!(
			{ reason: "threshold", errorMessage: "boom" },
			rig.ctx,
		);
		rig.handlers.get("auto_compaction_end")![0]!(
			{ reason: "threshold", skipped: true },
			rig.ctx,
		);

		await rig.waitForEntries(3);
		const records = await readFeedback({ filePath: feedbackFile });
		expect(records).toHaveLength(3);
		expect(records.map(r => r.meta?.kind).sort()).toEqual([
			"auto_compaction",
			"credential_disabled",
			"retry_fallback",
		]);
	});
});
