import type { ECS } from "./ecs";
import { ECS_ERROR, ECSError } from "./utils/error";

type FrameCallback = (timestampMs: number) => void;
// `any` and not `unknown`, so a `cancelFrame` that takes a number still compiles.
type RequestFrame = (callback: FrameCallback) => any;
type CancelFrame = (handle: any) => void;
type FrameGlobal = {
	requestAnimationFrame?: RequestFrame;
	cancelAnimationFrame?: CancelFrame;
};

export interface FrameStepperOptions {
	/** Delta used by `step()` when no dt is supplied, in seconds. Without it,
	 * `step()` advances by `ecs.fixedTimestep`, so one call runs one fixed step. */
	readonly fixedDt?: number;
	/** Clamp browser-frame deltas before forwarding them to `ECS.update()`, in
	 * seconds. Default 0.25. A backgrounded tab suspends rAF. The first frame
	 * after it resumes carries the whole suspended interval as one delta, and
	 * without the clamp that lands in `update()`'s accumulator as a giant
	 * catch-up burst (bounded by `maxFixedSteps`, but still a burst). Manual
	 * `step()` deltas are deliberately not clamped, an explicit dt is trusted. */
	readonly maxDt?: number;
	/** Dependency injection for tests or non-browser hosts. Defaults to
	 * `requestAnimationFrame`. It can return anything as the handle, such as a Node
	 * timer. */
	readonly requestFrame?: RequestFrame;
	/** Gets the handle of a frame that `pause()` no longer needs. Defaults to
	 * `cancelAnimationFrame` when `requestFrame` is left out too. Without it, the
	 * frame still fires, and the stepper ignores it. */
	readonly cancelFrame?: CancelFrame;
	/** Start the automatic frame loop immediately. */
	readonly autoStart?: boolean;
}

function validateDt(name: string, value: number): number {
	if (!(value >= 0) || !Number.isFinite(value)) {
		throw new ECSError(
			ECS_ERROR.INVALID_FRAME_STEP,
			`${name} must be a finite number >= 0, got ${value}`
		);
	}
	return value;
}

function validateFrameCount(count: number): number {
	if (!Number.isInteger(count) || count < 0) {
		throw new ECSError(
			ECS_ERROR.INVALID_FRAME_STEP,
			`frame count must be an integer >= 0, got ${count}`
		);
	}
	return count;
}

/**
 * Small host-side controller for manual ECS frame stepping.
 *
 * `ECS.update(dt)` is already the authoritative "run one frame" primitive.
 * This class wraps it with pause and play controls for browser loops and an explicit
 * `step()` method for debuggers, tests, editor tools, and rollback playback.
 */
export class FrameStepper {
	private readonly _ecs: ECS;
	private readonly _requestFrame?: RequestFrame;
	private readonly _cancelFrame?: CancelFrame;
	/** The callback of the current loop. A frame that carries another one was
	 * asked for before a `pause()`. */
	private _loop: FrameCallback | null = null;
	private _waiting = false;
	private _frameHandle: unknown;
	private _lastTimestampMs: number | null = null;
	private _fixedDt: number | undefined;
	private _maxDt: number;

	public constructor(ecs: ECS, options: FrameStepperOptions = {}) {
		this._ecs = ecs;
		if (options.fixedDt !== undefined) this.fixedDt = options.fixedDt;
		this._maxDt = validateDt("maxDt", options.maxDt ?? 0.25);
		const frameGlobal = globalThis as FrameGlobal;
		this._requestFrame =
			options.requestFrame ?? frameGlobal.requestAnimationFrame?.bind(globalThis);
		this._cancelFrame =
			options.cancelFrame ??
			(options.requestFrame === undefined
				? frameGlobal.cancelAnimationFrame?.bind(globalThis)
				: undefined);
		if (options.autoStart === true) this.play();
	}

	/** The value that you set, or `ecs.fixedTimestep` as it is now. */
	public get fixedDt(): number {
		return this._fixedDt ?? this._ecs.fixedTimestep;
	}

	public set fixedDt(value: number) {
		this._fixedDt = validateDt("fixedDt", value);
	}

	public get maxDt(): number {
		return this._maxDt;
	}

	public set maxDt(value: number) {
		this._maxDt = validateDt("maxDt", value);
	}

	public get isRunning(): boolean {
		return this._loop !== null;
	}

	/** Advance exactly one ECS frame. */
	public step(dt: number = this.fixedDt): void {
		this._ecs.update(validateDt("dt", dt));
	}

	/** Advance several fixed-size frames, useful for replaying a paused sim. */
	public stepFrames(count: number, dt: number = this.fixedDt): void {
		validateFrameCount(count);
		const frameDt = validateDt("dt", dt);
		for (let i = 0; i < count; i++) this._ecs.update(frameDt);
	}

	/** Start ticking with `requestAnimationFrame`. No-op when already running. A
	 * frame that throws stops the loop, and `play` starts it again. */
	public play(): void {
		if (this._loop !== null) return;
		if (this._requestFrame === undefined) {
			throw new ECSError(
				ECS_ERROR.INVALID_FRAME_STEP,
				"FrameStepper.play() requires requestAnimationFrame or a requestFrame option"
			);
		}
		const loop: FrameCallback = (timestampMs) => {
			if (this._loop === loop) this._runFrame(loop, timestampMs);
		};
		this._loop = loop;
		this._lastTimestampMs = null;
		try {
			this._requestNextFrame(loop);
		} catch (error) {
			this.pause();
			throw error;
		}
	}

	/** Stop the automatic frame loop. Manual `step()` still works while paused. */
	public pause(): void {
		this._loop = null;
		this._lastTimestampMs = null;
		const waiting = this._waiting;
		const handle = this._frameHandle;
		this._waiting = false;
		this._frameHandle = undefined;
		if (waiting) this._cancelFrame?.(handle);
	}

	public toggle(): void {
		if (this._loop !== null) this.pause();
		else this.play();
	}

	public dispose(): void {
		this.pause();
	}

	private _requestNextFrame(loop: FrameCallback): void {
		const handle: unknown = this._requestFrame?.(loop);
		if (this._loop !== loop) {
			this._cancelFrame?.(handle);
			return;
		}
		this._waiting = true;
		this._frameHandle = handle;
	}

	private _runFrame(loop: FrameCallback, timestampMs: number): void {
		this._waiting = false;
		// First frame after play() has no previous timestamp, use fixedDt.
		const rawDt =
			this._lastTimestampMs === null ? this.fixedDt : (timestampMs - this._lastTimestampMs) / 1000;
		this._lastTimestampMs = timestampMs;
		try {
			this._ecs.update(Math.min(validateDt("dt", rawDt), this._maxDt));
			if (this._loop === loop) this._requestNextFrame(loop);
		} catch (error) {
			this.pause();
			throw error;
		}
	}
}
