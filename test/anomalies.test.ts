import { describe, expect, test } from "bun:test";
import { AnomalyDetector, buildFrictionNudge, isBenignNoiseError } from "../src/anomalies.ts";

describe("isBenignNoiseError", () => {
	test("ignores bare exit code 1 from grep/rg/diff/cmp", () => {
		expect(isBenignNoiseError("bash", "rg needle src/", "Command exited with code 1")).toBe(true);
		expect(isBenignNoiseError("bash", "diff a.txt b.txt", "")).toBe(true);
	});

	test("does not ignore real grep/rg errors or non-bash tools", () => {
		expect(isBenignNoiseError("bash", "rg --bad-flag src/", "invalid option -- bad-flag")).toBe(false);
		expect(isBenignNoiseError("bash", "rg needle missing/", "No such file or directory")).toBe(false);
		expect(isBenignNoiseError("read", "rg.txt", "Command exited with code 1")).toBe(false);
	});
});

describe("AnomalyDetector", () => {
	test("flags slow bash/eval calls and ignores fast or non-eligible tools", () => {
		const detector = new AnomalyDetector({ slowThresholdMs: 30_000 });

		detector.onToolStart("c1", "bash", { command: "bun test" }, 1_000);
		expect(detector.onToolEnd("c1", "bash", { nowMs: 15_000 })).toBeNull();

		detector.onToolStart("c2", "read", { path: "big.txt" }, 1_000);
		expect(detector.onToolEnd("c2", "read", { nowMs: 45_000 })).toBeNull();

		detector.onToolStart("c3", "bash", { command: "bun test packages/api" }, 1_000);
		const medSlow = detector.onToolEnd("c3", "bash", { nowMs: 36_000 });
		expect(medSlow?.category).toBe("slow_loop");
		expect(medSlow?.severity).toBe("med");
		expect(medSlow?.summary).toContain("35.0s");

		detector.onToolStart("c4", "eval", { language: "py", title: "heavy query" }, 1_000);
		const highSlow = detector.onToolEnd("c4", "eval", { nowMs: 61_000, isError: true });
		expect(highSlow?.severity).toBe("high");
		expect(highSlow?.evidence).toContain("(errored)");
	});

	test("detects thrash bursts even at low timestamps and respects cooldown", () => {
		const detector = new AnomalyDetector({
			thrashThreshold: 3,
			thrashWindowMs: 60_000,
			thrashCooldownMs: 300_000,
		});

		expect(
			detector.onToolResult("e1", "edit", { isError: true, content: "stale tag", nowMs: 1_000 }),
		).toEqual([]);
		expect(
			detector.onToolResult("e2", "edit", { isError: true, content: "stale tag", nowMs: 2_000 }),
		).toEqual([]);

		const third = detector.onToolResult("e3", "edit", {
			isError: true,
			content: [{ type: "text", text: "stale tag" }],
			nowMs: 3_000,
		});
		expect(third).toHaveLength(1);
		expect(third[0]?.category).toBe("tool_friction");
		expect(third[0]?.summary).toBe("edit failed 3x within 1m (thrash burst)");

		// Within cooldown -> suppressed
		expect(
			detector.onToolResult("e4", "edit", { isError: true, content: "stale tag", nowMs: 4_000 }),
		).toEqual([]);

		// Self errors are never tracked
		for (let i = 0; i < 4; i++) {
			expect(
				detector.onToolResult(`hf${i}`, "harness_feedback", {
					isError: true,
					content: "validation error",
					nowMs: 10_000 + i,
				}),
			).toEqual([]);
		}
	});

	test("builds concise nudges for thrash and slow anomalies only", () => {
		const thrashNudge = buildFrictionNudge({
			category: "tool_friction",
			severity: "med",
			summary: "edit failed 3x",
			meta: { kind: "thrash_burst", toolName: "edit" },
		});
		expect(thrashNudge).toContain("[harness-feedback]");
		expect(thrashNudge).toContain("edit failed repeatedly");

		const slowNudge = buildFrictionNudge({
			category: "slow_loop",
			severity: "med",
			summary: "Slow bash",
			meta: { kind: "slow_tool", toolName: "bash", durationMs: 42_500 },
		});
		expect(slowNudge).toContain("42.5s");

		expect(
			buildFrictionNudge({
				category: "harness_bug",
				severity: "med",
				summary: "fallback",
				meta: { kind: "retry_fallback" },
			}),
		).toBeUndefined();
	});
});
