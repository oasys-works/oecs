/**
 * The rules of the frame stepper in plain code, for a check of the model alone. It is not a
 * copy of the engine. `oracle.test.mjs` runs the layer against it.
 */
export function withStepperRule(lib) {
	const { ECSError, ECS_ERROR } = lib;
	const checked = (name, value) => {
		if (value >= 0 && value < Infinity) return value;
		throw new ECSError(ECS_ERROR.INVALID_FRAME_STEP, `${name} must not be ${value}`);
	};

	class FrameStepper {
		constructor(ecs, options = {}) {
			const own = options.requestFrame;
			Object.assign(this, { ecs, own: options.fixedDt, limit: options.maxDt ?? 0.25 });
			this.request = own ?? globalThis.requestAnimationFrame;
			this.cancel =
				options.cancelFrame ?? (own === undefined ? globalThis.cancelAnimationFrame : undefined);
			this.isRunning = false;
			/** The one frame that can run an update. */
			this.next = null;
			if (options.autoStart) this.play();
		}

		get fixedDt() {
			return this.own ?? this.ecs.fixedTimestep;
		}
		set fixedDt(value) {
			this.own = checked("fixedDt", value);
		}
		get maxDt() {
			return this.limit;
		}
		set maxDt(value) {
			this.limit = checked("maxDt", value);
		}

		step(dt) {
			const { ecs } = this;
			const clock = ecs._store.frameClock;
			const size = ecs.fixedTimestep;
			if (dt === undefined && this.own === undefined && clock.accumulator < size) {
				while (clock.accumulator + size - size >= size) clock.accumulator -= size * 2 ** -53;
			}
			ecs.update(checked("dt", dt ?? this.fixedDt));
		}

		stepFrames(count, dt) {
			for (let i = 0; i < count; i++) this.step(dt);
		}

		play() {
			if (this.isRunning) return;
			if (this.request === undefined)
				throw new ECSError(ECS_ERROR.INVALID_FRAME_STEP, "no source of frames");
			this.isRunning = true;
			this.last = null;
			try {
				this.ask();
			} catch (error) {
				this.pause();
				throw error;
			}
		}

		pause() {
			const { next } = this;
			this.isRunning = false;
			this.next = null;
			if (next?.given) this.cancel?.(next.handle);
		}

		toggle() {
			if (this.isRunning) this.pause();
			else this.play();
		}

		dispose() {
			this.pause();
		}

		ask() {
			const mine = { given: false };
			this.next = mine;
			const { request } = this;
			mine.handle = request((time) => {
				if (this.next === mine) this.frame(time);
			});
			mine.given = true;
			if (this.next !== mine) this.cancel?.(mine.handle);
		}

		frame(time) {
			this.next = null;
			const passed = this.last === null ? this.fixedDt : (time - this.last) / 1000;
			this.last = time;
			try {
				this.ecs.update(Math.min(checked("dt", passed), this.limit));
				if (this.isRunning && this.next === null) this.ask();
			} catch (error) {
				this.pause();
				throw error;
			}
		}
	}
	return { ...lib, FrameStepper };
}
