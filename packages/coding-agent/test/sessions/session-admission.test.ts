import { describe, expect, test } from "bun:test";
import {
	createSessionAdmission,
	type SessionAdmissionBlocker,
	type SessionOperation,
} from "@/modules/sessions/host/session-admission";
import type { SessionId } from "@/shared/identifiers";
import { sessionId } from "../support/identifiers";

const first = sessionId("admission-first");
const second = sessionId("admission-second");

type Outcome = SessionAdmissionBlocker | "admitted";

const outcomeOf = (
	held: SessionOperation,
	wanted: SessionOperation,
	wantedSession: SessionId = first
): Outcome => {
	const admission = createSessionAdmission();
	admission.acquire(held, held === "reload" ? undefined : first);
	const result = admission.acquire(
		wanted,
		wanted === "reload" ? undefined : wantedSession
	);
	return result.kind === "admitted" ? "admitted" : result.blockedBy;
};

describe("Session admission", () => {
	test.each<
		[wanted: SessionOperation, held: SessionOperation, outcome: Outcome]
	>([
		["opening", "opening", "admitted"],
		["opening", "work", "admitted"],
		["opening", "exclusive", "exclusive"],
		["opening", "reload", "reload"],
		["work", "opening", "admitted"],
		["work", "work", "admitted"],
		["work", "exclusive", "exclusive"],
		["work", "reload", "reload"],
		["exclusive", "opening", "opening"],
		["exclusive", "work", "work"],
		["exclusive", "exclusive", "exclusive"],
		["exclusive", "reload", "reload"],
		["reload", "opening", "opening"],
		["reload", "work", "work"],
		["reload", "exclusive", "exclusive"],
		["reload", "reload", "reload"],
	])("%s beside %s in the same Session: %s", (wanted, held, outcome) => {
		expect(outcomeOf(held, wanted)).toBe(outcome);
	});

	test.each<SessionOperation>([
		"opening",
		"work",
		"exclusive",
	])("one Session's %s never blocks another Session", (held) => {
		expect(outcomeOf(held, "opening", second)).toBe("admitted");
		expect(outcomeOf(held, "work", second)).toBe("admitted");
		expect(outcomeOf(held, "exclusive", second)).toBe("admitted");
	});

	test("work outside any Session yields only to a reload", () => {
		const admission = createSessionAdmission();
		const deletion = admission.acquire("exclusive", first);
		const work = admission.acquire("work");
		expect(work.kind).toBe("admitted");
		if (deletion.kind === "admitted") {
			deletion.release();
		}

		// It still holds off a reload, which would replace what it is using.
		expect(admission.acquire("reload")).toMatchObject({ blockedBy: "work" });
		if (work.kind === "admitted") {
			work.release();
		}
		expect(admission.acquire("reload").kind).toBe("admitted");
		expect(admission.acquire("work")).toMatchObject({ blockedBy: "reload" });
	});

	test.each<[held: SessionOperation, blocker: SessionAdmissionBlocker | null]>([
		["opening", null],
		["work", "work"],
		["exclusive", "exclusive"],
		["reload", "reload"],
	])("an idle Host beside %s is kept for: %s", (held, blocker) => {
		const admission = createSessionAdmission();
		admission.acquire(held, held === "reload" ? undefined : first);

		expect(admission.blocksUnload(first) ?? null).toBe(blocker);
		expect(admission.blocksUnload(second) ?? null).toBe(
			held === "reload" ? "reload" : null
		);
	});

	test("releasing the same operation twice does not free another holder's place", () => {
		const admission = createSessionAdmission();
		const released = admission.acquire("work", first);
		admission.acquire("work", first);
		if (released.kind === "admitted") {
			released.release();
			released.release();
		}

		expect(admission.acquire("exclusive", first)).toMatchObject({
			blockedBy: "work",
		});
	});

	test("closing refuses new operations at once and waits only for exclusive ones", async () => {
		const admission = createSessionAdmission();
		const exclusive = admission.acquire("exclusive", first);
		admission.acquire("work", second);
		let closed = false;
		const closing = admission.close().then(() => {
			closed = true;
		});

		for (const operation of ["opening", "work", "exclusive"] as const) {
			expect(admission.acquire(operation, second)).toMatchObject({
				blockedBy: "shutdown",
			});
		}
		expect(admission.acquire("reload")).toMatchObject({
			blockedBy: "shutdown",
		});
		expect(closed).toBe(false);
		if (exclusive.kind === "admitted") {
			exclusive.release();
		}
		await closing;
	});

	test("closing does not wait for a reload, which may be what is closing it", async () => {
		const admission = createSessionAdmission();
		admission.acquire("reload");
		await admission.close();
		expect(admission.isReloading()).toBe(true);
	});
});
