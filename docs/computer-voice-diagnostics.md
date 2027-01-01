# Diagnosing a Computer voice turn on Desktop

Start with the dedicated **Computer** session, not the selected chat. Use its existing access controls. Desktop does not create a second transcript, send an analytics event, or grant remote access. A filtered attempt has no admitted message to look up.

For an authorized local inspection on macOS, the default hidden Computer binding is `~/.local-operator/computer-use/session-registry/default.json`. Its `session_id` addresses `sessions(op="info", session=...)` and a bounded `sessions(op="peek", session=..., steps=5)` in Local Operator, even when the session is not listed in the sidebar. Treat those results as private. Do not share a transcript, session ID or digest, log file, or adjacent log lines.

This read-only command derives the lookup digest from the default binding. It prints only the local timestamp, fixed stage labels and numeric counters for that session. Use the corresponding config and log roots if your app overrides them.

```sh
python3 - <<'PY'
from hashlib import sha256
import json
from pathlib import Path
import re

home = Path.home()
registry = home / '.local-operator/computer-use/session-registry/default.json'
try:
    binding = json.loads(registry.read_text())
    sid = binding.get('session_id') if isinstance(binding, dict) else None
except (OSError, ValueError):
    sid = None
if not isinstance(sid, str) or not re.fullmatch('[a-f0-9]{12}', sid):
    raise SystemExit('No valid default Computer session found.')
session = sha256(sid.encode()).hexdigest()
path = home / 'Library/Application Support/Local Operator/logs/backend-service.log'
stages = set('''start ready first_audio first_gap input_failed reconnecting speech verifying
filtered refused admitted dispatch working_applied working_stale working_unsupported
first_hud first_activity terminal undelivered cancelled replay mute stop hide closed fallback failed_closed'''.split())
filter_reasons = {'filtered_bystander', 'insufficient_audio'}
keys = 'stream attempt episode_id segment_seq elapsed_ms attempt_ms'.split()
print('local_time', *keys, 'stage', 'reason')
with path.open(errors='replace') as log:
    for line in log:
        prefix, marker, data = line.partition('[computer] voice_flow ')
        stamp = re.match(r'^\[([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:.]+)\]', prefix)
        if not marker or not stamp:
            continue
        try:
            row = json.loads(data)
        except (ValueError, RecursionError):
            continue
        if not isinstance(row, dict) or row.get('computer') != session:
            continue
        stage = row.get('stage')
        if not isinstance(stage, str) or stage not in stages:
            continue
        reason = row.get('reason')
        if reason is not None and (not isinstance(reason, str) or reason not in filter_reasons):
            continue
        values = [row.get(k) for k in keys]
        if all(v is None or type(v) is int and 0 <= v < 2**53 for v in values):
            print(stamp[1], *('-' if v is None else v for v in values), stage, '-' if reason is None else reason)
PY
```

- `stream` counts live bridges in this Desktop process. Use the local timestamp to separate restarts. `start` follows session binding and voice-slot acquisition. `elapsed_ms` is monotonic from the start of live setup. The first forwarded PCM frame (`first_audio`) and server `ready` are independent; either can be first. Neither proves audible speech.
- No `first_audio` means Desktop did not report forwarding PCM. `first_gap` means a silence-gap control passed through, not that Voice Lock rejected speech. If neither appears, check the input device and capture path. `input_failed` is a native input shutdown; the bridge discards the unfinished utterance without requesting a flush. Retry with a working mic. None of these is a speaker verdict.
- `attempt` is local to this stream. `attempt_ms` starts at the first observed cue or verdict, not at the start of microphone input. `episode_id` and `segment_seq` are optional numeric upstream counters; use them to distinguish closely spaced segments. A reconnect can reset numbering.
- `filtered` distinguishes `filtered_bystander` from `insufficient_audio`. A filter can arrive without `speech`, `verifying` or an episode number. Then `attempt_ms` starts at the verdict; zero does **not** mean zero audio, nor does the verdict identify who spoke or what was said.
- A bystander verdict that ends a visible check can show a retry note. Neither `filtered_bystander` nor `insufficient_audio` can end a numbered check without a matching episode. The bridge still discards buffered audio, and a short command’s own admission can still arrive. While listening, a bystander verdict on the first check within eight seconds of an answered live turn can show a brief inline retry hint on that same stream. It never replaces the answer or resends audio. Other passive checks stay quiet. `refused` means admission was declined; a pending approval still needs attention. No audio, text, speaker details, URLs, tokens or raw session IDs belong in these records.
- `admitted` → `dispatch` → `working_applied` shows the handoff to Desktop and the companion. `working_stale` or `working_unsupported` means the companion did not confirm the cue. `first_hud` is a confirmed display response (the local `Thinking…` fallback frame satisfies it), not proof that an action executed. `first_activity` is the turn's first real output — a streamed delta or a non-clear `computer_hud_display` progress frame; if `dispatch` and `first_hud` are followed by no `first_activity`, the turn produced nothing yet and the wait is upstream of Desktop. `terminal`, `undelivered` or `cancelled` closes the local display attempt. Compare these timings with the existing Computer session’s action history, not the time the mic animation ended. A `replay` row means the live service failed while an utterance was in flight and Desktop sent that utterance’s audio (the bridge’s in-memory window: the in-flight utterance plus its 300 ms pre-roll, capped at 12 s in total) to the Stage A utterance door after the fallback began listening; the rows after it are that replayed turn and keep the dropped utterance’s `attempt` and `episode_id` join.
- `mute`, `hide` and `stop` are local controls. `closed`, `fallback` and `failed_closed` describe bridge shutdown. A native discard may close the stream before its control event arrives. A failed input also sends a generation-scoped mute, including in Stage A where there is no stream. Neither path flushes an unfinished utterance.
- Mute cancels pending speech but leaves work running. Stop, Esc, closing the Pill or toggling it closed interrupts the bound work without deleting the session. Stop alone leaves the draft visible. Listening never runs while hidden. After choosing listening, the next hotkey summon requests a fresh capture; typing or muting leaves it off.
- A claimed `stage_a_resume` can start local capture only when the daemon explicitly reports live mode off. A failed or missing probe is not permission. The dedicated session bind can overlap this probe, but the voice slot and capture wait for both. A press waits only a short budget for the probe (stale-while-revalidate): past it the cached last-known live reading decides and the probe keeps running, so a probe timeout never adds seconds before the live stream starts. `startup_failed` is a setup problem, not a speaker verdict.
- A live request switches to fresh Stage A capture only on paired daemon and WebSocket closes: live disabled (`4501`) or an explicitly authorized transport outage (`4503`, `live_transport_unavailable`, `fallback: stage_a`). Only the former suspends routing for subsequent presses. The bridge forwards audio once and never re-streams it to the live service; the only audio it keeps is a memory-only window for the utterance being verified — that utterance’s audio and, between verdicts, a rolling 300 ms pre-roll, 12 s at most in total — dropped at the utterance’s verdict and used solely to replay a dropped utterance through Stage A (`replay`). Leave Voice Lock enabled throughout diagnosis.
- If best-effort verification is unavailable, a compatible native companion can receive a Stage A draft for review. It is not an admitted message or a worker instruction. Only an explicit submission of the draft starts a turn.
