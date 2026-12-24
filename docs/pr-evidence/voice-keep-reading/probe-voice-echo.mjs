#!/usr/bin/env node
/**
 * SPEAKER -> MICROPHONE ECHO PROBE for "Keep reading while I talk" (issue 2638).
 *
 * QUESTION IT ANSWERS: with the reply playing out of your speakers, how much of
 * it does the microphone hear, with the browser's echo cancellation ON (exactly
 * how the app's voice page captures: vad-mic.ts) and OFF (a control)? If the
 * microphone hears the reply, the voice detector would hear the assistant as if
 * it were you.
 *
 * RUN IT YOURSELF (macOS), from any checkout that has `pnpm install` done:
 *
 *   node docs/pr-evidence/voice-keep-reading/probe-voice-echo.mjs
 *
 * WHAT IT DOES, in order (about 35 seconds in total, nothing else is touched):
 *   1. Prints this plan and waits 5 seconds. Press Ctrl-C then to cancel.
 *   2. Makes ONE spoken sentence (about 8 seconds) with macOS `say`, into a new
 *      folder under your temp directory.
 *   3. Opens a hidden Electron window (the repo's own Electron, not the Local
 *      Operator app). macOS may ask "Electron would like to access the
 *      microphone": allow it.
 *   4. Twice (echo cancellation ON, then OFF), the hidden window:
 *        - listens 2 seconds of room quiet (baseline),
 *        - plays the sentence through your DEFAULT OUTPUT at your CURRENT system
 *          volume, in the same kind of Web Audio context the voice page uses,
 *        - keeps listening 1 second after it ends.
 *      PLEASE STAY QUIET during this, and set the volume where you normally
 *      listen to the assistant.
 *   5. Prints a table of numbers (levels in dB, no audio) and a plain verdict.
 *
 * WHAT IT RECORDS AND WHERE: the microphone samples are held IN MEMORY inside the
 * hidden window, analysed there, and thrown away when the window closes. They are
 * never written to disk, never sent anywhere (no network call is made), and never
 * played back. The only files are the spoken sentence and two tiny helper files in
 * the temp folder from step 2, which this script deletes when it exits (also on
 * Ctrl-C or an error). It does not change any app setting or system volume.
 *
 * `--selftest` checks the analysis maths on synthetic signals with no audio and no
 * microphone, and exits.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SENTENCE =
	"Here is a short test sentence. The assistant is reading its reply while you talk, " +
	"and this probe checks whether the microphone can hear it.";
const BASELINE_S = 2;
const TAIL_S = 1;

/**
 * Pure analysis (also injected into the hidden window, so it must not use any
 * outside name). `ref` is what was played and `mic` what was captured, both mono
 * Float32 at `rate`; `startIdx` is the mic sample index when playback was started.
 * Returns dB levels and the echo estimate: the best-fitting delayed copy of `ref`
 * inside the mic signal (a least-squares gain over lags 0..400 ms).
 */
function analyse(ref, mic, rate, startIdx) {
	const db = (x) => 10 * Math.log10(Math.max(x, 1e-12));
	const power = (a, from, to) => {
		let s = 0;
		const n = Math.max(1, to - from);
		for (let i = from; i < to; i++) s += a[i] * a[i];
		return s / n;
	};
	// Work at about 8 kHz so the lag search is cheap.
	const step = Math.max(1, Math.round(rate / 8000));
	const down = (a, from, to) => {
		const out = [];
		for (let i = from; i < to; i += step) out.push(a[i]);
		return Float32Array.from(out);
	};
	const noiseEnd = Math.max(1, startIdx - Math.round(0.2 * rate));
	const noisePower = power(mic, 0, noiseEnd);
	const playEnd = Math.min(mic.length, startIdx + ref.length);
	const playPower = power(mic, startIdx, playEnd);
	const r = down(ref, 0, ref.length);
	const maxLag = Math.round(0.4 * (rate / step));
	const m = down(mic, startIdx, Math.min(mic.length, playEnd + maxLag * step));
	let best = { lag: 0, gain: 0, corr: 0 };
	const refEnergy = r.reduce((s, v) => s + v * v, 0);
	for (let lag = 0; lag <= maxLag; lag++) {
		let dot = 0;
		let mEnergy = 0;
		const n = Math.min(r.length, m.length - lag);
		if (n <= 0) break;
		for (let i = 0; i < n; i++) {
			dot += r[i] * m[i + lag];
			mEnergy += m[i + lag] * m[i + lag];
		}
		const corr = dot / Math.sqrt(Math.max(refEnergy * mEnergy, 1e-24));
		if (Math.abs(corr) > Math.abs(best.corr))
			best = { lag, gain: dot / Math.max(refEnergy, 1e-24), corr };
	}
	const refPower = power(ref, 0, ref.length);
	const echoPower = best.gain * best.gain * refPower;
	return {
		noiseDb: db(noisePower),
		playedDb: db(refPower),
		micDuringPlaybackDb: db(playPower),
		echoDb: db(echoPower),
		echoAboveNoiseDb: db(echoPower) - db(noisePower),
		echoLossDb: db(refPower) - db(echoPower),
		correlation: Math.abs(best.corr),
		lagMs: Math.round((best.lag / (rate / step)) * 1000),
	};
}

/** Plain-English reading of the echo level above the room's own noise. */
function verdictFor(aboveNoiseDb) {
	if (aboveNoiseDb < 3)
		return "the reply is not audible to the microphone (below the room noise)";
	if (aboveNoiseDb < 10)
		return "the reply is faintly audible to the microphone (it may sometimes trigger the detector)";
	return "the reply is clearly audible to the microphone (the detector will hear the assistant as you)";
}

function selfTest() {
	const rate = 48000;
	const n = 4 * rate;
	const ref = new Float32Array(n);
	for (let i = 0; i < n; i++)
		ref[i] = 0.3 * Math.sin(i * 0.05) * Math.sin(i * 0.0004);
	const start = 2 * rate;
	const noise = () => (Math.random() - 0.5) * 0.002;
	const make = (gain, lagSamples) => {
		const mic = new Float32Array(start + n + rate);
		for (let i = 0; i < mic.length; i++) mic[i] = noise();
		for (let i = 0; i < n; i++) mic[start + lagSamples + i] += gain * ref[i];
		return mic;
	};
	const loud = analyse(ref, make(0.2, Math.round(0.05 * rate)), rate, start);
	const quiet = analyse(ref, make(0.002, Math.round(0.05 * rate)), rate, start);
	const silent = analyse(ref, make(0, 0), rate, start);
	const ok = (cond, what) => {
		if (!cond) {
			console.error(`selftest FAILED: ${what}`);
			process.exit(1);
		}
	};
	ok(Math.abs(loud.lagMs - 50) <= 3, `lag ${loud.lagMs} should be about 50`);
	ok(Math.abs(loud.echoLossDb - 13.98) < 1, `loss ${loud.echoLossDb} ~ 14 dB`);
	ok(verdictFor(loud.echoAboveNoiseDb).includes("clearly"), "loud is clear");
	ok(
		verdictFor(quiet.echoAboveNoiseDb).includes("faintly") ||
			verdictFor(quiet.echoAboveNoiseDb).includes("not audible"),
		"quiet is not clear",
	);
	ok(
		verdictFor(silent.echoAboveNoiseDb).includes("not audible"),
		"silence is inaudible",
	);
	ok(quiet.echoLossDb > loud.echoLossDb + 30, "loss grows as the echo shrinks");
	console.log(
		"selftest ok: lag, loss and verdict bands behave on synthetic signals",
	);
}

/* ------------------------------ the hidden window ------------------------------ */

const PAGE = `<!doctype html><meta charset="utf-8"><body><script>
${analyse.toString()}
const BASELINE_S = ${BASELINE_S};
const TAIL_S = ${TAIL_S};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function run(aec) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: aec, noiseSuppression: aec, autoGainControl: aec },
  });
  const ctx = new AudioContext();
  await ctx.resume();
  const rate = ctx.sampleRate;
  const sample = await ctx.decodeAudioData(window.probe.sample().slice(0).buffer);
  const ref = sample.getChannelData(0);
  const chunks = [];
  let total = 0;
  const source = ctx.createMediaStreamSource(stream);
  const tap = ctx.createScriptProcessor(4096, 1, 1);
  const mute = ctx.createGain();
  mute.gain.value = 0; // never feed the microphone back to the speakers
  tap.onaudioprocess = (e) => {
    const c = new Float32Array(e.inputBuffer.getChannelData(0));
    chunks.push(c);
    total += c.length;
  };
  source.connect(tap);
  tap.connect(mute);
  mute.connect(ctx.destination);
  await wait(BASELINE_S * 1000);
  const startIdx = total;
  const player = ctx.createBufferSource();
  player.buffer = sample;
  player.connect(ctx.destination);
  player.start();
  await wait((sample.duration + TAIL_S) * 1000);
  tap.disconnect();
  source.disconnect();
  stream.getTracks().forEach((t) => t.stop());
  const mic = new Float32Array(total);
  let at = 0;
  for (const c of chunks) { mic.set(c, at); at += c.length; }
  const devices = (await navigator.mediaDevices.enumerateDevices())
    .filter((d) => d.deviceId === 'default' && d.kind !== 'videoinput')
    .map((d) => d.kind + ': ' + d.label);
  const result = analyse(ref, mic, rate, startIdx);
  await ctx.close();
  return { aec, rate, seconds: Number(sample.duration.toFixed(1)), devices, ...result };
}
(async () => {
  try {
    const on = await run(true);
    await wait(1500);
    const off = await run(false);
    window.probe.done({ on, off });
  } catch (e) {
    window.probe.done({ error: String(e && e.message || e) });
  }
})();
</script>`;

const PRELOAD = `const { contextBridge, ipcRenderer } = require('electron');
const fs = require('node:fs');
let bytes = null;
contextBridge.exposeInMainWorld('probe', {
  sample: () => (bytes ??= new Uint8Array(fs.readFileSync(process.env.PROBE_SAMPLE))),
  done: (result) => ipcRenderer.send('probe-done', result),
});`;

async function electronMain(dir) {
	const { app, BrowserWindow, ipcMain, session, systemPreferences } =
		await import("electron");
	app.dock?.hide?.();
	await app.whenReady();
	const mic = await systemPreferences.askForMediaAccess("microphone");
	if (!mic) {
		console.error(
			"The microphone is not allowed for Electron. Allow it in System Settings > Privacy & Security > Microphone, then run again.",
		);
		app.exit(3);
		return;
	}
	session.defaultSession.setPermissionRequestHandler((_wc, perm, cb, d) =>
		cb(perm === "media" && (d.mediaTypes ?? []).every((t) => t === "audio")),
	);
	session.defaultSession.setPermissionCheckHandler(
		(_wc, perm) => perm === "media",
	);
	const win = new BrowserWindow({
		show: false,
		webPreferences: {
			preload: join(dir, "preload.cjs"),
			contextIsolation: true,
			sandbox: false,
			autoplayPolicy: "no-user-gesture-required",
			backgroundThrottling: false,
		},
	});
	ipcMain.once("probe-done", (_e, result) => {
		console.log(`RESULT ${JSON.stringify(result)}`);
		app.exit(result?.error ? 4 : 0);
	});
	await win.loadFile(join(dir, "probe.html"));
}

/* ----------------------------------- launcher ----------------------------------- */

function report(result) {
	if (result.error) {
		console.error(`The probe failed: ${result.error}`);
		return 4;
	}
	const row = (label, a, b) =>
		`${label.padEnd(44)}${String(a).padStart(14)}${String(b).padStart(14)}`;
	const f = (x) => `${x.toFixed(1)} dB`;
	const { on, off } = result;
	console.log(
		`\nDevices: ${on.devices.join(" | ") || "default in / default out"}`,
	);
	console.log(`Sentence: ${on.seconds} s, sample rate ${on.rate} Hz\n`);
	console.log(row("", "echo cancel ON", "echo cancel OFF"));
	console.log(row("room noise before playback", f(on.noiseDb), f(off.noiseDb)));
	console.log(
		row(
			"microphone during playback",
			f(on.micDuringPlaybackDb),
			f(off.micDuringPlaybackDb),
		),
	);
	console.log(
		row("the reply as heard by the microphone", f(on.echoDb), f(off.echoDb)),
	);
	console.log(
		row(
			"... above the room noise",
			f(on.echoAboveNoiseDb),
			f(off.echoAboveNoiseDb),
		),
	);
	console.log(
		row("loss from speaker to microphone", f(on.echoLossDb), f(off.echoLossDb)),
	);
	console.log(
		row(
			"match with the played sentence (0..1)",
			on.correlation.toFixed(2),
			off.correlation.toFixed(2),
		),
	);
	console.log(
		`\nEcho cancellation removed ${(off.echoDb - on.echoDb).toFixed(1)} dB of the reply.`,
	);
	console.log(
		`VERDICT (as the app captures, echo cancel ON): ${verdictFor(on.echoAboveNoiseDb)}.`,
	);
	console.log(
		`Control (echo cancel OFF): ${verdictFor(off.echoAboveNoiseDb)}.`,
	);
	return 0;
}

async function launcher() {
	if (process.argv.includes("--selftest")) return selfTest();
	if (process.platform !== "darwin") {
		console.error("This probe uses macOS `say`; run it on a Mac.");
		process.exit(2);
	}
	let electronPath;
	try {
		electronPath = createRequire(fileURLToPath(import.meta.url))("electron");
	} catch {
		console.error(
			"Cannot find the repo's Electron. Run `pnpm install` in this checkout first.",
		);
		process.exit(2);
	}
	console.log(
		[
			"This will play ONE spoken sentence (about 8 s) TWICE through your default speakers",
			"at your current volume, and listen with your default microphone while it plays.",
			"Nothing is recorded to disk or sent anywhere. Please stay quiet for about 35 s.",
			"Starting in 5 seconds; press Ctrl-C to cancel.",
		].join("\n"),
	);
	await new Promise((r) => setTimeout(r, 5000));
	const dir = mkdtempSync(join(tmpdir(), "voice-echo-probe-"));
	let child = null;
	const cleanup = () => {
		try {
			child?.kill("SIGTERM");
		} catch {}
		rmSync(dir, { recursive: true, force: true });
	};
	process.on("SIGINT", () => {
		cleanup();
		process.exit(130);
	});
	let code = 1;
	try {
		const sample = join(dir, "sample.wav");
		const say = spawnSync(
			"say",
			[
				"-o",
				sample,
				"--file-format=WAVE",
				"--data-format=LEI16@24000",
				SENTENCE,
			],
			{ stdio: "inherit" },
		);
		if (say.status !== 0) throw new Error("`say` could not make the sentence");
		writeFileSync(join(dir, "probe.html"), PAGE);
		writeFileSync(join(dir, "preload.cjs"), PRELOAD);
		const env = { ...process.env, PROBE_SAMPLE: sample };
		for (const key of Object.keys(env))
			if (key.startsWith("CMUX_") || key.startsWith("LOP_")) delete env[key];
		child = spawn(
			electronPath,
			[fileURLToPath(import.meta.url), "--probe", dir],
			{
				env,
				stdio: ["ignore", "pipe", "inherit"],
			},
		);
		let out = "";
		child.stdout.on("data", (d) => {
			out += d;
		});
		const exit = await new Promise((r) => child.on("exit", r));
		const line = out.split("\n").find((l) => l.startsWith("RESULT "));
		code = line ? report(JSON.parse(line.slice(7))) : Number(exit) || 1;
		if (!line) console.error("The probe produced no result.");
	} finally {
		cleanup();
		console.log("\nTemporary files deleted.");
	}
	process.exit(code);
}

if (process.versions.electron) {
	const dir = process.argv[process.argv.indexOf("--probe") + 1];
	electronMain(dir);
} else {
	launcher();
}
