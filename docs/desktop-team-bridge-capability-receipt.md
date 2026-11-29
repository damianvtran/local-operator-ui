# Desktop Team Bridge capability receipt

This is a local diagnostic, not a Team Bridge feature launch. It witnesses one
ordinary Desktop `GET /v1/capabilities` answer on the paired connection, sent
with the app's existing bearer. It names the selected Core version only after
an already scheduled health tick, begun after the answer, corroborates the
same instance and version. It does not poll the hub, establish pairing,
activate a feature, or attest membership permissions. Use it on an installed
patch only **after independent candidate QA has verified the file output**.

## Capture from the signed-in installed app (macOS)

1. Before the normal, approved first patch install, take a metadata-only
   baseline after the old app has quiesced. For a later capture, wait for a
   normal quit before taking a new baseline; no diagnostic restart is needed.
   In one terminal, define the helper and record the baseline without printing it:

   ```sh
   h4_receipt() {
   python3 - "$@" <<'PY'
   from contextlib import ExitStack
   from io import BytesIO
   import json
   import os
   from pathlib import Path
   import re
   import stat
   import sys

   directory = Path.home() / 'Library/Application Support/Local Operator/logs'
   paths = [directory / name for name in ('backend-service.old.log', 'backend-service.log')]
   version = rb'(?:unknown|(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2})'
   flag = rb'(?:1|"missing"|"unsupported")'
   pattern = re.compile(
       rb'\[([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3})\] '
       rb'\[debug\] \[desktop-team-bridge-capabilities\] '
       rb'(\{"backendVersion":"' + version + rb'","team_bridge_endpoint_member_removal":'
       + flag + rb',"team_bridge_leave_withdraws_agent":' + flag + rb'\})\r?\n'
   )
   inconclusive = 'No fresh receipt; inconclusive.'

   def require(ok):
       if not ok:
           raise ValueError('unprovable log position')

   def metadata(info):
       require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
       # Birth time on macOS disambiguates an inode reused between commands.
       birth = getattr(info, 'st_birthtime_ns', getattr(info, 'st_birthtime', None))
       return [info.st_dev, info.st_ino, birth, info.st_size, info.st_mtime_ns, info.st_ctime_ns]

   def snapshot():
       state = []
       for path in paths:
           try:
               state.append(metadata(path.lstat()))
           except FileNotFoundError:
               state.append(None)
       require(None in state or state[0][:3] != state[1][:3])
       return state

   def same(a, b):
       return a is not None and b is not None and a[:3] == b[:3]

   def append_offset(old, current, moved=False):
       require(same(old, current) and current[3] >= old[3])
       # A rename can change ctime alone. Without extra bytes, any other
       # change is not an append and could mask replacement or truncation.
       if current[3] == old[3]:
           require(current[4] == old[4] if moved else current == old)
       return old[3]

   def offsets(baseline, current):
       old_archive, old_active = baseline
       archive, active = current
       if old_archive == archive:
           if old_active is None:
               return [None, 0]
           return [None, append_offset(old_active, active)]
       # Exactly one retained rotation: the former active is now the archive
       # and its successor exists. Otherwise some newer rows could be lost.
       require(active is not None and not same(old_archive, active))
       return [append_offset(old_active, archive, moved=True), 0]

   def scan(baseline, current):
       starts = offsets(baseline, current)
       newest = None
       with ExitStack() as opened:
           flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
           logs = [opened.enter_context(os.fdopen(os.open(path, flags), 'rb'))
                   if expected else None for path, expected in zip(paths, current)]

           def verify():
               require(all(log is None or metadata(os.fstat(log.fileno())) == expected
                           for log, expected in zip(logs, current)))
               require(snapshot() == current)

           verify()
           # The writer appends, then renames to the sole archive at 10 MiB.
           # Never chase unbounded growth or read beyond the captured sizes.
           for log, expected, start in zip(logs, current, starts):
               if log is None or start is None or start == expected[3]:
                   continue
               count = expected[3] - start
               require(0 < count <= 10 * 1024 * 1024)
               # electron-log marks the in-place crop it uses if rename fails.
               require(log.read(len(b'[log cropped]')) != b'[log cropped]')
               log.seek(max(0, start - 1))
               at_line_start = start == 0 or log.read(1) == b'\n'
               data = log.read(count)
               require(len(data) == count and data.endswith(b'\n'))
               lines = BytesIO(data)
               if not at_line_start:
                   lines.readline()  # never accept a line begun before baseline
               for line in lines:
                   match = pattern.fullmatch(line)
                   if match:
                       newest = match.groups()
           verify()  # discard even a valid match when the scan raced a writer
       return ' '.join(value.decode('ascii') for value in newest) if newest else inconclusive

   try:
       current = snapshot()
       if sys.argv[1:] == ['baseline']:
           require(snapshot() == current)
           print(json.dumps(current, separators=(',', ':')))
       else:
           require(len(sys.argv) == 3 and sys.argv[1] == 'scan')
           baseline = json.loads(sys.argv[2])
           require(isinstance(baseline, list) and len(baseline) == 2 and
                   all(item is None or (isinstance(item, list) and len(item) == 6
                       and type(item[3]) is int and item[3] >= 0) for item in baseline))
           print(scan(baseline, current))
   except (OSError, ValueError, TypeError):
       print(inconclusive)
   PY
   }
   H4_BASELINE="$(h4_receipt baseline)"
   ```

2. Open Desktop normally; confirm **the running UI** is on the released patch,
   not just the on-disk binary or `lop --version`. Keep the existing account and
   backend configuration. Open Team Bridge normally and allow the app's regular
   capability refresh and the following scheduled health tick (normally every
   10 seconds). Do not change credentials, clear caches, or exercise a membership
   action.
3. In the same terminal, run `h4_receipt scan "$H4_BASELINE"`. It uses append
   order, not local time, to select the newest complete row. If the log changes
   during the scan, retry with the **same** baseline once logging is quiet.

Only the validated timestamp and three metadata fields are printed. Do not
export raw log lines, stdout, or either log file. A positive requires **both**
values to be numeric `1` in the same fresh receipt and `backendVersion` to be the
exact expected selected Core release. `missing`, `unsupported`, `unknown`, a
version mismatch, or no fresh receipt is inconclusive for the forwarding gate.
In particular a cold/expired status cache is not evidence that the hub lacks
H4. A receipt is a point-in-time witness, not a durable status assertion.

Identical corroborated responses from one attachment are not re-logged. A new
attachment or launch can write its first receipt again; a corroborated
absent-to-positive transition also writes a new receipt. The scan trusts normal
append/rename logs, not edited or copied files. Truncation, a crop, or rotation
beyond the single retained archive is inconclusive. If the baseline is no
longer usable, take a fresh baseline after the next normal quit rather than
accepting an older positive.
