// Moving a thread over the real T3 web app: pair → send a message (a thread in the active project) → the command
// palette's "Move to project…" → pick the other project → "Move thread" → T3's toast, and the server reports the thread
// in that project at its root; then "Move to project…" → "No project" → the thread in No project, in a folder of its
// own under the scratch dir. Asserts on the DOM and the server projection (GET /api/orchestration/threads/:id).
// Run via dev/browser-smoke.sh. Env: T3_WEB (web app), BRIDGE (facet), PAIR, PAIR2 (single-use pairing codes),
// SCRATCH (the host's scratch dir), CHROMIUM.

import { sleep } from "../wait.ts";
import { chromium, type Page } from "playwright-core";

const webAppUrl = required("T3_WEB").replace(/\/$/, "");
const bridgeUrl = required("BRIDGE").replace(/\/$/, "");
const pairToken = required("PAIR2");
const scratch = required("SCRATCH").replace(/\/+$/, "");
const launchTimeout = Number(process.env["E2E_LAUNCH_TIMEOUT_MS"] ?? 60000);
const chrome = process.env["CHROMIUM"] ?? "/usr/bin/chromium";
const heading = (message: string) => console.log(`\n=== move-flow: ${message} ===`);

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

const token = await bridgeToken();
async function bridgeToken(): Promise<string> {
	const response = await fetch(`${bridgeUrl}/oauth/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
			subject_token: required("PAIR"),
			subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
			requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
		}).toString(),
	});
	const body = (await response.json().catch(() => ({}))) as { access_token?: string };
	if (!response.ok || !body.access_token) throw new Error(`pairing token exchange failed: ${response.status} ${JSON.stringify(body)}`);
	return body.access_token;
}

type Projection = { runs: { status?: string }[]; thread: { projectId: string; worktreePath: string | null } };
async function projection(threadId: string): Promise<Projection> {
	const response = await fetch(`${bridgeUrl}/api/orchestration/threads/${threadId}`, { headers: { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" } });
	if (!response.ok) throw new Error(`projection fetch failed: ${response.status}`);
	const body = (await response.json()) as { projection?: Projection } & Projection;
	return (body.projection ?? body) as Projection;
}
async function projects(): Promise<{ id: string; title: string; workspaceRoot: string }[]> {
	const response = await fetch(`${bridgeUrl}/api/projects`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
	return ((await response.json()) as { projects?: { id: string; title: string; workspaceRoot: string }[] }).projects ?? [];
}
async function until<T>(what: string, deadline: number, poll: () => Promise<{ ok: boolean; value?: unknown }>): Promise<T> {
	let last = "pending";
	while (Date.now() < deadline) {
		const result = await poll();
		if (result.ok) return result.value as T;
		last = JSON.stringify(result.value ?? null).slice(0, 300);
		await sleep(250);
	}
	throw new Error(`${what} timed out. Last state: ${last}`);
}

/** The thread menu's "Move to project…", from the command palette (the thread's actions are listed there). */
async function openMoveDialog(page: Page): Promise<void> {
	await page.keyboard.press("Control+k");
	await page.getByTestId("command-palette").waitFor({ state: "visible", timeout: 10000 });
	await page.keyboard.type("move to project");
	const action = page.getByRole("option", { name: /move to project/i }).first();
	await action.waitFor({ state: "visible", timeout: 8000 });
	await action.click();
	await page.getByRole("dialog").getByText("Move thread to project").waitFor({ state: "visible", timeout: 8000 });
}

try {
	heading("pair → a thread → Move to project → the other project → No project");
	const browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
	const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
	const wsFrames: string[] = [];
	page.on("pageerror", (error) => console.log(`[pageerror] ${error.message.slice(0, 200)}`));
	page.on("websocket", (ws) => ws.on("framesent", (frame) => wsFrames.push(String(frame.payload))));

	await page.goto(`${webAppUrl}/pair#${new URLSearchParams({ token: pairToken })}`, { waitUntil: "domcontentloaded" });
	await page.waitForSelector("[contenteditable]", { timeout: 30000 });

	// A thread, launched by the first message in the active project; wait for its reply so it has no unfinished work.
	const text = `move flow ${Date.now()}`;
	const editor = page.locator('[contenteditable="true"]').first();
	await editor.click();
	await page.keyboard.type(text);
	await page.keyboard.press("Enter");
	const launch = await until<string>("orchestration.launchThread", Date.now() + launchTimeout, async () => {
		const frame = wsFrames.find((f) => f.includes('"orchestration.launchThread"') && f.includes(text));
		return frame ? { ok: true, value: frame } : { ok: false, value: wsFrames.length };
	});
	const launched = JSON.parse(launch) as { payload?: { threadId?: string; projectId?: string } };
	const threadId = launched.payload?.threadId;
	if (threadId === undefined) throw new Error("launchThread carried no threadId");
	await until("the first run completed", Date.now() + launchTimeout, async () => {
		const statuses = (await projection(threadId)).runs.map((run) => run.status);
		return statuses[0] === "completed" ? { ok: true } : { ok: false, value: statuses };
	});
	const all = await projects();
	const fromId = (await projection(threadId)).thread.projectId;
	const from = all.find((project) => project.id === fromId);
	const to = all.find((project) => project.id !== from?.id && !project.workspaceRoot.startsWith(scratch));
	if (from === undefined || to === undefined) throw new Error(`two projects to move between: ${JSON.stringify(all)}`);
	console.log(`thread ${threadId.slice(0, 8)} in ${from.title}; moving it to ${to.title}`);

	// The dialog lists the other projects and No project; pick the other project and move.
	await openMoveDialog(page);
	const dialog = page.getByRole("dialog");
	await dialog.getByText(to.title, { exact: true }).click();
	await dialog.getByRole("button", { name: "Move thread" }).click();
	await page.getByText("Thread workspace updated").first().waitFor({ state: "visible", timeout: 15000 });
	await until("the server has the thread in the other project, at its root", Date.now() + 15000, async () => {
		const thread = (await projection(threadId)).thread;
		return thread.projectId === to.id && thread.worktreePath === null ? { ok: true } : { ok: false, value: thread };
	});
	console.log(`moved: the thread is in ${to.title}`);

	// Then to No project: a folder of its own under the scratch dir.
	await openMoveDialog(page);
	await dialog.getByText("No project", { exact: true }).click();
	await dialog.getByRole("button", { name: "Move thread" }).click();
	await page.getByText("Thread workspace updated").first().waitFor({ state: "visible", timeout: 15000 });
	const inScratch = await until<Projection["thread"]>("the server has the thread in No project, in a folder of its own", Date.now() + 15000, async () => {
		const thread = (await projection(threadId)).thread;
		return thread.worktreePath?.startsWith(`${scratch}/`) === true ? { ok: true, value: thread } : { ok: false, value: thread };
	});
	console.log(`moved: the thread is in No project, in ${inScratch.worktreePath}`);

	await browser.close();
	console.log("\nmove-flow: PASS");
	process.exit(0);
} catch (error) {
	console.error(`\nmove-flow: FAIL — ${(error as Error).message}`);
	process.exit(1);
}
