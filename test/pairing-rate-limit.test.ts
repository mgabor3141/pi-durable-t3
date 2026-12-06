// The pairing limiter forgets an address once it has no failure left in the window (review-backlog-bridge finding 2).
// It kept every address that ever sent a wrong code, an empty list for each, so a caller with many addresses (IPv6 gives
// one plenty) grew the map without bound.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PairingRateLimit } from "../src/t3/auth.ts";

beforeEach(() => vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z"), toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

it("an address that comes back after the window is forgotten, and still limited within it", () => {
	const limit = new PairingRateLimit();
	for (let attempt = 0; attempt < 10; attempt++) {
		expect(limit.blocked("a")).toBe(false);
		limit.fail("a");
	}
	expect(limit.blocked("a"), "ten failures in the window block").toBe(true);
	vi.advanceTimersByTime(61_000);
	expect(limit.blocked("a"), "the window passed").toBe(false);
	expect(limit.size, "an address with no failure left is forgotten").toBe(0);
});

it("addresses that never come back are forgotten once their window has passed", () => {
	const limit = new PairingRateLimit();
	for (let address = 0; address < 1000; address++) {
		limit.blocked(`2001:db8::${address.toString(16)}`);
		limit.fail(`2001:db8::${address.toString(16)}`);
	}
	expect(limit.size).toBe(1000);
	vi.advanceTimersByTime(61_000);
	expect(limit.blocked("2001:db8::ffff")).toBe(false);
	expect(limit.size, "only what failed in the window is remembered").toBe(0);
});
