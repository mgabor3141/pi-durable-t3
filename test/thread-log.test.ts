// What `thread_log` shows of an entry (`src/t3/thread-log.ts`), for entries a turn rarely writes.
import { expect, it } from "vitest";
import { logEntry } from "../src/t3/thread-log.ts";

it("a tool call stored without arguments shows with empty arguments, and does not throw", () => {
	const entry = { id: 1, kind: "pi.assistant", model: [{ role: "assistant" as const, content: [{ type: "toolCall" as const, id: "c", name: "bash" } as never], timestamp: 5 }] };
	expect(logEntry(entry)).toEqual({ kind: "assistant", at: 5, text: "", calls: [{ tool: "bash", input: "" }] });
});
