// `attachT3`'s `hostPressure`: the machine load warnings of T3 0.1.14 (`hostPressure` capability, the config stream's
// `hostPressureUpdated`), from the integrator's reading of its environment, polled as T3's `HostResources.pressure`
// samples: every 5 seconds while a client listens, changes only, the latest replayed to a client that joins.
import { sleep } from "./wait.ts";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import * as Schema from "effect/Schema";
import { type HostPressure as SentPressure, ServerConfigStreamEvent } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { attachT3, mintPairingCode, type HostPressure } from "../src/bridge.ts";
import { HostPressureFeed } from "../src/t3/host-pressure.ts";
import { connectWs, getJson, pair, waitListening } from "./ws-rpc.ts";
import { makeThreads } from "./threads-harness.ts";

const PORT = 5760;
const BARE_PORT = 5761;

const calm: HostPressure = { memory: "none", cpu: "none", io: "none", disk: "none", diskFreeBytes: null, heaviestAgents: [] };
const short: HostPressure = { ...calm, memory: "severe" };

afterEach(() => void vi.useRealTimers());

function recordingLog() {
	const warnings: { message: string; fields?: Record<string, unknown> }[] = [];
	return { warnings, log: { info: () => {}, warn: (message: string, fields?: Record<string, unknown>) => void warnings.push({ message, ...(fields === undefined ? {} : { fields }) }) } };
}

it("reads every 5 seconds while someone watches, sends changes only, replays the latest to a new watcher, and stops when nobody watches", async () => {
	vi.useFakeTimers({ now: 1_000_000 });
	let reading = calm;
	let reads = 0;
	const feed = new HostPressureFeed(() => (reads++, reading), recordingLog().log);
	const first: unknown[] = [];
	const stopFirst = feed.watch((pressure) => first.push(pressure));
	await vi.advanceTimersByTimeAsync(0);
	expect(first, "the first reading, calm too: T3 sends its first sample").toEqual([{ ...calm, severeSince: {} }]);
	await vi.advanceTimersByTimeAsync(5_000);
	expect(reads).toBe(2);
	expect(first, "unchanged: nothing").toHaveLength(1);
	reading = short;
	await vi.advanceTimersByTimeAsync(5_000);
	expect(first[1]).toEqual({ ...short, severeSince: { memory: 1_010_000 } });
	const second: unknown[] = [];
	const stopSecond = feed.watch((pressure) => second.push(pressure));
	expect(second, "the latest, at once").toEqual([first[1]]);
	await vi.advanceTimersByTimeAsync(5_000);
	expect(reads, "one reading for every watcher").toBe(4);
	expect(first[2], "unchanged, still severe since then").toBeUndefined();
	stopFirst();
	stopSecond();
	await vi.advanceTimersByTimeAsync(60_000);
	expect(reads, "nobody watches: no reading").toBe(4);
});

it("dates a severe kind from when it became severe, and from anew after nobody watched for over 30 seconds (T3's episodes)", async () => {
	vi.useFakeTimers({ now: 1_000_000 });
	let reading = short;
	const feed = new HostPressureFeed(() => reading, recordingLog().log);
	const seen: SentPressure[] = [];
	let stop = feed.watch((pressure) => seen.push(pressure));
	await vi.advanceTimersByTimeAsync(0);
	expect(seen.at(-1)!.severeSince).toEqual({ memory: 1_000_000 });
	reading = { ...short, disk: "severe", diskFreeBytes: 1024 ** 3 };
	await vi.advanceTimersByTimeAsync(5_000);
	expect(seen.at(-1)!.severeSince, "memory keeps its start").toEqual({ memory: 1_000_000, disk: 1_005_000 });
	stop();
	await vi.advanceTimersByTimeAsync(20_000);
	stop = feed.watch((pressure) => seen.push(pressure));
	await vi.advanceTimersByTimeAsync(0);
	expect(seen.at(-1)!.severeSince, "watched again within 30 seconds: the same episode").toEqual({ memory: 1_000_000, disk: 1_005_000 });
	stop();
	await vi.advanceTimersByTimeAsync(31_000);
	stop = feed.watch((pressure) => seen.push(pressure));
	await vi.advanceTimersByTimeAsync(0);
	expect(seen.at(-1)!.severeSince, "it may have cleared and returned meanwhile").toEqual({ memory: 1_056_000, disk: 1_056_000 });
	reading = calm;
	await vi.advanceTimersByTimeAsync(5_000);
	expect(seen.at(-1)).toEqual({ ...calm, severeSince: {} });
	stop();
});

it("logs a reading that fails or is not T3's shape once, keeps the last one, and is calm after six in a row (T3's unread samples)", async () => {
	vi.useFakeTimers({ now: 1_000_000 });
	let reading: () => HostPressure = () => short;
	const { warnings, log } = recordingLog();
	const feed = new HostPressureFeed(async () => reading(), log);
	const seen: SentPressure[] = [];
	const stop = feed.watch((pressure) => seen.push(pressure));
	await vi.advanceTimersByTimeAsync(0);
	expect(seen).toHaveLength(1);
	reading = () => {
		throw new Error("workspace unreachable");
	};
	await vi.advanceTimersByTimeAsync(5 * 5_000);
	expect(seen, "five failures: the warning stays").toHaveLength(1);
	expect(warnings).toEqual([{ message: "host pressure: cannot read", fields: { error: "workspace unreachable" } }]);
	await vi.advanceTimersByTimeAsync(5_000);
	expect(seen.at(-1), "the sixth: calm, so a warning does not outlive what it was about").toEqual({ ...calm, severeSince: {} });
	await vi.advanceTimersByTimeAsync(5_000);
	expect(seen, "still failing: still calm, and not told again").toHaveLength(2);
	expect(warnings).toHaveLength(1);
	reading = () => short;
	await vi.advanceTimersByTimeAsync(5_000);
	expect(seen.at(-1), "read again: a new episode").toEqual({ ...short, severeSince: { memory: 1_040_000 } });
	reading = () => ({ ...short, heaviestAgents: [{ threadId: null, agent: "pi", memoryBytes: 1.5, cpuCores: null }] });
	await vi.advanceTimersByTimeAsync(5_000);
	expect(seen, "not T3's shape: not sent").toHaveLength(3);
	expect(warnings, "a new run of failures is told again").toHaveLength(2);
	expect(warnings[1]!.message).toBe("host pressure: cannot read");
	expect(String(warnings[1]!.fields!["error"])).toContain("memoryBytes");
	stop();
});

it("a watcher that comes while the last round's read is still on its way waits for it, and that read's outcome is not its own", async () => {
	vi.useFakeTimers({ now: 1_000_000 });
	let reads = 0;
	let inFlight = 0;
	let mostInFlight = 0;
	const { warnings, log } = recordingLog();
	const feed = new HostPressureFeed(async () => {
		const read = ++reads;
		mostInFlight = Math.max(mostInFlight, ++inFlight);
		await new Promise((resolve) => setTimeout(resolve, 20_000));
		inFlight--;
		// The first read hangs and fails, as a read of a workspace that stopped answering does.
		if (read === 1) throw new Error("workspace unreachable");
		return short;
	}, log);
	const stop = feed.watch(() => {});
	await vi.advanceTimersByTimeAsync(1_000);
	stop();
	const seen: unknown[] = [];
	const stopAgain = feed.watch((pressure) => seen.push(pressure));
	await vi.advanceTimersByTimeAsync(18_000);
	expect(reads, "the new round waits for the read on its way").toBe(1);
	await vi.advanceTimersByTimeAsync(2_000);
	expect(reads, "and reads once it has ended").toBe(2);
	expect(warnings, "a failure of the round that ended is not told").toEqual([]);
	await vi.advanceTimersByTimeAsync(19_000);
	expect(mostInFlight, "one read at a time").toBe(1);
	expect(seen).toEqual([{ ...short, severeSince: { memory: 1_040_000 } }]);
	stopAgain();
});

it("advertises hostPressure only when the integrator reads it, and sends hostPressureUpdated to a config stream that asks", async () => {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	let reading = calm;
	let reads = 0;
	const stateDir = join(f.root, "t3-state");
	const t3 = await attachT3(f.harness, {
		models: f.model.models,
		stateDir,
		env: new NodeExecutionEnv({ cwd: f.root }),
		listen: { host: "127.0.0.1", port: PORT },
		hostPressure: () => (reads++, reading),
	});
	const bareDir = join(f.root, "t3-bare");
	const bare = await attachT3(f.harness, { models: f.model.models, stateDir: bareDir, env: new NodeExecutionEnv({ cwd: f.root }), listen: { host: "127.0.0.1", port: BARE_PORT } });
	try {
		expect(await waitListening(PORT)).toBe(true);
		expect(await waitListening(BARE_PORT)).toBe(true);
		const capabilities = async (port: number) => (await getJson(port, "/.well-known/t3/environment")).body["capabilities"] as Record<string, unknown>;
		expect((await capabilities(PORT))["hostPressure"]).toBe(true);
		expect((await capabilities(BARE_PORT))["hostPressure"]).toBeUndefined();

		const ws = await connectWs(PORT, await pair(PORT, mintPairingCode(stateDir).code));
		const bareWs = await connectWs(BARE_PORT, await pair(BARE_PORT, mintPairingCode(bareDir).code));
		try {
			type Event = { type: string; payload?: unknown };
			const events = (socket: typeof ws, stream: number) => socket.chunks(stream).flatMap((frame) => (frame.values ?? []) as Event[]);
			const unasked = await ws.open("subscribeServerConfig", {});
			const asked = await ws.open("subscribeServerConfig", { hostPressure: true });
			const bareAsked = await bareWs.open("subscribeServerConfig", { hostPressure: true });
			await expect.poll(() => events(ws, asked).map((event) => event.type)).toEqual(["snapshot", "hostPressureUpdated"]);
			expect(events(ws, asked)[1]!.payload).toEqual({ ...calm, severeSince: {} });
			reading = short;
			await expect.poll(() => events(ws, asked).length, { timeout: 8_000 }).toBe(3);
			expect(events(ws, asked)[2]).toMatchObject({ type: "hostPressureUpdated", payload: { memory: "severe", severeSince: { memory: expect.any(Number) } } });
			await expect.poll(() => events(ws, unasked).length).toBe(1);
			expect(events(ws, unasked).map((event) => event.type), "a client that did not ask is sent none (T3's gate)").toEqual(["snapshot"]);
			await expect.poll(() => events(bareWs, bareAsked).length).toBe(1);
			expect(events(bareWs, bareAsked).map((event) => event.type), "nothing to send without a reading").toEqual(["snapshot"]);
			for (const event of [...events(ws, asked), ...events(ws, unasked)]) expect(() => Schema.decodeUnknownSync(ServerConfigStreamEvent)(event)).not.toThrow();
		} finally {
			ws.close();
			bareWs.close();
		}
		await sleep(500);
		const after = reads;
		await sleep(5_500);
		expect(reads, "no client listens: no reading").toBe(after);
	} finally {
		await t3.close();
		await bare.close();
	}
}, 60_000);
