import { describe, expect, it, vi } from "vitest";
import { pidAlive } from "../../server/process-utils.js";

describe("pidAlive", () => {
	it("EPERM 视为「还在」：没权限发信号不等于进程已经没了", () => {
		const err = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		const spy = vi.spyOn(process, "kill").mockImplementation(() => {
			throw err;
		});
		try {
			expect(pidAlive(4242)).toBe(true);
		} finally {
			spy.mockRestore();
		}
	});

	it("ESRCH / 非法 pid 视为「不在」", () => {
		const err = Object.assign(new Error("no such process"), { code: "ESRCH" });
		const spy = vi.spyOn(process, "kill").mockImplementation(() => {
			throw err;
		});
		try {
			expect(pidAlive(4242)).toBe(false);
		} finally {
			spy.mockRestore();
		}
		expect(pidAlive(0)).toBe(false);
		expect(pidAlive(process.pid)).toBe(false);
	});
});
