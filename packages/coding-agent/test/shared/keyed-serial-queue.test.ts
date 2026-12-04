import { expect, test } from "bun:test";
import {
	createKeyedSerialQueue,
	createKeyedSerialQueueRegistry,
} from "@/shared/utils/keyed-serial-queue";

test("same-key operations wait their turn without blocking independent keys", async () => {
	const queue = createKeyedSerialQueue();
	const firstStarted = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const order: string[] = [];
	const first = queue.run("session-a", async () => {
		order.push("first-start");
		firstStarted.resolve();
		await releaseFirst.promise;
		order.push("first-end");
		return "first";
	});
	await firstStarted.promise;
	const second = queue.run("session-a", async () => {
		order.push("second");
		return "second";
	});
	const independent = queue.run("session-b", async () => {
		order.push("independent");
		return "independent";
	});

	expect(await independent).toBe("independent");
	expect(order).toEqual(["first-start", "independent"]);
	releaseFirst.resolve();
	expect(await first).toBe("first");
	expect(await second).toBe("second");
	expect(order).toEqual(["first-start", "independent", "first-end", "second"]);
});

test("an idle root recreates its queue without splitting same-key operations", async () => {
	let queuesCreated = 0;
	const registry = createKeyedSerialQueueRegistry((onIdle) => {
		queuesCreated += 1;
		return createKeyedSerialQueue({ onIdle });
	});
	const order: string[] = [];
	await registry.run("canonical-root", "session-a", async () => {
		order.push("idle-round");
	});

	const firstStarted = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const first = registry.run("canonical-root", "session-a", async () => {
		order.push("first-start");
		firstStarted.resolve();
		await releaseFirst.promise;
		order.push("first-end");
	});
	await firstStarted.promise;
	const second = registry.run("canonical-root", "session-a", async () => {
		order.push("second");
	});

	expect(queuesCreated).toBe(2);
	expect(order).toEqual(["idle-round", "first-start"]);
	releaseFirst.resolve();
	await Promise.all([first, second]);
	expect(order).toEqual(["idle-round", "first-start", "first-end", "second"]);
});

test("the root registry reuses a queue while another key is active and recreates it after rejection", async () => {
	let queuesCreated = 0;
	const registry = createKeyedSerialQueueRegistry((onIdle) => {
		queuesCreated += 1;
		return createKeyedSerialQueue({ onIdle });
	});
	const releaseFirst = Promise.withResolvers<void>();
	const releaseSecond = Promise.withResolvers<void>();
	const first = registry.run("canonical-root", "session-a", async () => {
		await releaseFirst.promise;
		return "first";
	});
	const second = registry.run("canonical-root", "session-b", async () => {
		await releaseSecond.promise;
		throw new Error("operation failed");
	});

	expect(queuesCreated).toBe(1);
	releaseFirst.resolve();
	expect(await first).toBe("first");
	// Finishing one key must not evict the queue while another key is active.
	expect(
		await registry.run("canonical-root", "session-c", async () => "third")
	).toBe("third");
	expect(queuesCreated).toBe(1);

	releaseSecond.resolve();
	await expect(second).rejects.toThrow("operation failed");
	// A fresh queue proves registry removal without relying on GC scheduling.
	expect(
		await registry.run("canonical-root", "session-a", async () => "fresh")
	).toBe("fresh");
	expect(queuesCreated).toBe(2);
});
