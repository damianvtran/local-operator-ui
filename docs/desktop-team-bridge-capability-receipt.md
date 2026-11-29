# Desktop Team Bridge capability receipt

This is a local diagnostic, not a Team Bridge feature launch. It witnesses one
ordinary authenticated Desktop `GET /v1/capabilities` answer, for the Core version
selected by the app at the time. It does not poll the hub, establish pairing,
activate a feature, or attest membership permissions. Use it on an installed
patch only **after independent candidate QA has verified the file output**.

## Capture from the signed-in installed app (macOS)

1. Quit the running Desktop app. In a terminal, record a cutoff after it quits:
   `AFTER="$(python3 -c 'from datetime import datetime; print(datetime.now().isoformat(sep=" ", timespec="milliseconds"))')"`.
2. Open the installed Desktop app normally; confirm **the running UI** is on
   the released patch, not just the on-disk binary or `lop --version`. Keep the
   existing account and backend configuration. Open Team Bridge normally and
   allow the app's ordinary capability refresh. Do not change credentials,
   clear caches, or exercise a membership action.
3. In the same terminal, read the newest matching receipt after the cutoff:

   ```sh
   python3 - "$AFTER" <<'PY'
   import re
   import sys
   from pathlib import Path

   directory = Path.home() / 'Library/Application Support/Local Operator/logs'
   version = rb'(?:unknown|(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2})'
   flag = rb'(?:1|"missing"|"unsupported")'
   pattern = re.compile(
       rb'\[([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3})\] '
       rb'\[debug\] \[desktop-team-bridge-capabilities\] '
       rb'(\{"backendVersion":"' + version + rb'","team_bridge_endpoint_member_removal":'
       + flag + rb',"team_bridge_leave_withdraws_agent":' + flag + rb'\})\r?\n'
   )
   cutoff = sys.argv[1].encode('ascii')
   newest = None
   for name in ('backend-service.old.log', 'backend-service.log'):
       try:
           with (directory / name).open('rb') as log:
               for line in log:
                   match = pattern.fullmatch(line)
                   if match and match[1] > cutoff and (newest is None or match[1] >= newest[0]):
                       newest = match.groups()
       except FileNotFoundError:
           pass
   print(' '.join(value.decode('ascii') for value in newest) if newest else 'No fresh receipt; inconclusive.')
   PY
   ```

Only the validated timestamp and three metadata fields are printed. Do not
export raw log lines, stdout, or either log file. A positive requires **both**
values to be numeric `1` in the same fresh receipt and `backendVersion` to be the
exact expected selected Core release. `missing`, `unsupported`, `unknown`, a
version mismatch, or no fresh receipt is inconclusive for the forwarding gate.
In particular a cold/expired status cache is not evidence that the hub lacks
H4. A receipt is a point-in-time witness, not a durable status assertion.

Identical responses from one attachment are not re-logged. A new attachment
or launch can write its first receipt again; a complete absent-to-positive
transition also writes a new receipt. Read promptly: the backend logger keeps
only its current file and one archive. If both have rolled past the receipt,
use a fresh launch and a new cutoff rather than accepting an older positive.
