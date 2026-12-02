import type { ChildProcess } from "node:child_process";
import { Duplex } from "node:stream";

const INSTANCE = /^[A-Za-z0-9_-]{43}$/;
const DEFERRED = /^deferred [a-z][a-z-]*$/;
// The v1 greeting is the longest frame (including a decimal PID). Bound the
// unfinished frame as well as complete frames; the daemon is not an IPC relay.
const MAX_FRAME = "desktop-idle-update-v1 ".length + 16 + 1 + 43;

export type IdleStopResult = "stopped" | "deferred" | "unavailable";

/** One capability for one direct Node child, never recovered by PID or port. */
export class DesktopIdleUpdateChannel {
	static from(child: ChildProcess): DesktopIdleUpdateChannel | null {
		const fd = child.stdio[3];
		return child.pid && fd instanceof Duplex
			? new DesktopIdleUpdateChannel(child, fd)
			: null;
	}

	private buffer = Buffer.alloc(0);
	private hello: string | null = null;
	private closed = false;
	private invalid = false;
	private zeroExit = false;
	private request: {
		instance: string;
		accepted: boolean;
		finish: (result: IdleStopResult) => void;
	} | null = null;

	private constructor(
		private readonly child: ChildProcess,
		private readonly fd: Duplex,
	) {
		fd.on("data", (chunk: Buffer) => this.receive(chunk));
		fd.on("end", () => this.end());
		fd.on("close", () => this.end());
		fd.on("error", () => this.invalidate());
		child.once("exit", (code, signal) => {
			if (code !== 0 || signal !== null) return this.invalidate();
			this.zeroExit = true;
			if (!this.request) this.invalidate();
			else this.completeStop();
		});
		child.once("error", () => this.invalidate());
	}

	matches(instance: string): boolean {
		return (
			!this.invalid &&
			!this.closed &&
			!this.zeroExit &&
			!this.request &&
			this.child.exitCode === null &&
			this.child.signalCode === null &&
			this.hello === instance
		);
	}

	stop(instance: string, timeoutMs: number): Promise<IdleStopResult> {
		if (!this.matches(instance)) return Promise.resolve("unavailable");
		return new Promise((resolve) => {
			const timer = setTimeout(() => this.invalidate(), timeoutMs);
			this.request = {
				instance,
				accepted: false,
				finish: (result) => {
					clearTimeout(timer);
					this.request = null;
					resolve(result);
				},
			};
			this.fd.write(`stop ${instance}\n`, (error) => {
				if (error) this.invalidate();
			});
		});
	}

	private receive(chunk: Buffer): void {
		if (this.invalid) return;
		const next = Buffer.concat([this.buffer, chunk]);
		const newline = next.indexOf(10);
		if (newline < 0 && next.length <= MAX_FRAME) {
			this.buffer = next;
			return;
		}
		// There is never a second unsolicited frame: v1 waits for our next
		// request after hello/deferred, and closes after accepted.
		if (newline < 0 || newline > MAX_FRAME || newline + 1 !== next.length) {
			this.invalidate();
			return;
		}
		this.buffer = Buffer.alloc(0);
		const frame = next.subarray(0, newline).toString("utf8");
		if (this.hello === null) {
			const prefix = `desktop-idle-update-v1 ${this.child.pid} `;
			const instance = frame.slice(prefix.length);
			if (!frame.startsWith(prefix) || !INSTANCE.test(instance)) {
				this.invalidate();
				return;
			}
			this.hello = instance;
			return;
		}
		const request = this.request;
		if (!request || request.accepted) {
			this.invalidate();
			return;
		}
		if (frame === `accepted ${request.instance}`) {
			request.accepted = true;
		} else if (DEFERRED.test(frame) && !this.zeroExit) {
			request.finish("deferred");
		} else {
			this.invalidate();
		}
	}

	private end(): void {
		this.closed = true;
		if (!this.request?.accepted || this.buffer.length) this.invalidate();
		else this.completeStop();
	}

	private completeStop(): void {
		// The OS exit event can precede FD delivery. EOF after a whole receipt
		// proves the final frame isn't truncated or followed by protocol noise.
		if (this.closed && this.zeroExit && this.request?.accepted)
			this.request.finish("stopped");
	}

	private invalidate(): void {
		this.invalid = true;
		this.request?.finish("unavailable");
		this.fd.destroy();
	}
}
