#!/bin/bash
# Local Operator Backend Installation Script for Linux
# This script sets up a virtual environment for the Local Operator backend
# without requiring sudo or admin privileges.

# Exit on error, undefined variables, and failed pipe commands
set -e  # Exit immediately if a command exits with a non-zero status
set -u  # Error on unset variables
set -o pipefail  # Fail if any command in a pipe fails

# Configuration
# Variables APP_NAME and MIN_PYTHON_VERSION removed as they were unused
VENV_NAME="local-operator-venv"
APP_DATA_DIR="${HOME}/.config/local-operator"
VENV_PATH="${APP_DATA_DIR}/${VENV_NAME}"
LOG_FILE="${APP_DATA_DIR}/backend-install.log"
TIMESTAMP=$(date +"%Y-%m-%d_%H-%M-%S")

# Which environment this installs into - the app's decision, handed in. See the
# macOS script for why the script must not re-derive it (a packaged and an
# unpackaged instance use different environments, and only the app knows which
# it is); `LOCAL_OPERATOR_VENV_PATH` is set from `managedVenvPath`.
: "${LOCAL_OPERATOR_VENV_PATH:=$VENV_PATH}"
VENV_PATH="$LOCAL_OPERATOR_VENV_PATH"

# Keep CPython's bytecode cache out of the application directory.
#
# Same reason as the macOS script: an interpreter writing __pycache__/*.pyc
# beside its own stdlib sources writes into the installed tree. Linux does not
# code-seal the app the way macOS does, so this is uniformity and hygiene here
# rather than the load-bearing fix it is on macOS - but it is also the value a
# standalone run of this script has to agree with, because the app and the
# script must not disagree about where bytecode goes.
: "${PYTHONPYCACHEPREFIX:=${APP_DATA_DIR}/python-bytecode-cache}"
export PYTHONPYCACHEPREFIX

# The refusal half of the pair, set rather than merged with whatever the caller
# had: CPython reads the flag before its first import, so nothing this script
# runs - `-m venv`, pip, the venv they create - can write a `__pycache__` at
# all. Kept in step with the app's `withPythonBytecodeCache`, which sets both
# variables on every python it spawns.
export PYTHONDONTWRITEBYTECODE=1

# Create app data directory if it doesn't exist
if ! mkdir -p "${APP_DATA_DIR}"; then
  echo "ERROR: Unable to create app data directory at ${APP_DATA_DIR}"
  echo "Please check permissions and try again."
  exit 1
fi

# Handle cleanup on script exit
cleanup() {
  # Remove any temporary files created during execution
  if [ -f "${APP_DATA_DIR}/get-pip.py" ]; then
    rm -f "${APP_DATA_DIR}/get-pip.py"
  fi
  echo "$(date): Cleanup completed."
}

# Set trap only for manual interruption (SIGINT, SIGTERM), not normal exits
trap cleanup SIGINT SIGTERM


# Start logging
exec > >(tee -a "${LOG_FILE}") 2>&1
echo "[${TIMESTAMP}]: Starting Local Operator backend installation..."
echo "[${TIMESTAMP}]: System information: $(uname -a)"

# Nothing is fetched here but the package itself.
#
# This script used to download a third-party FFmpeg binary from a GitHub release
# into `${APP_DATA_DIR}/bin`, and under `set -e` a failed download killed the
# install before the venv existed - so a machine that can reach PyPI but not
# github.com could not install at all. Nothing in the app or in `local-operator`
# ever executed that binary. Tooling a task actually needs is acquired later, on
# demand, through the app's Console with the user's approval; this script's job is
# the environment below and nothing else. (`_log_internal`, the logging helper
# that read like a second `log` and existed only for that section, went with it.)
# Function to check if a command exists
command_exists() {
  command -v "$1" >/dev/null 2>&1
}

# Function to log messages with timestamp
log() {
  local timestamp
  timestamp=$(date +"%Y-%m-%d %H:%M:%S")
  echo "[${timestamp}] $1"
}

# Function to display error messages and exit
error_exit() {
  log "ERROR: $1" >&2
  exit "${2:-1}"
}

# Function to check if Python binary is valid for current architecture
is_valid_python_binary() {
  local python_path="$1"
  
  # First check if file exists and is executable
  if [ ! -f "${python_path}" ] || [ ! -x "${python_path}" ]; then
    return 1
  fi
  
  # Try to run a simple Python command to verify it works on current architecture
  "${python_path}" -c "print('Testing Python executable')" >/dev/null 2>&1
  return $?
}

# Check for network connectivity to key servers.
#
# Bounded on both spellings: `--connect-timeout 5`/`--max-time 30` for curl and
# `--timeout=30`/`--tries=1` for wget (a single attempt, whose timeout covers
# connect and read since wget has no separate connect bound for BusyBox). 5 ends
# a black-hole network; 30 is the stall bound and is deliberately well above a
# slow-but-working link's answer time, because a probe that fails a working
# connection is noise users learn to ignore.
#
# `--fail` turns an HTTP error status into a non-zero exit (a proxy's 403/407,
# any 4xx/5xx). It does NOT notice a captive portal answering 200 with its own
# HTML page - measured, a portal-shaped 200 exits 0 with and without the flag -
# so this check answers "did a request to the host complete", and the PyPI probe
# below is the one that also checks WHAT came back.
check_connectivity() {
  log "Checking network connectivity..."
  local servers=("pypi.org" "bootstrap.pypa.io")
  local has_connectivity=false
  
  for server in "${servers[@]}"; do
    if command_exists curl; then
      if curl --fail --connect-timeout 5 --max-time 30 -s "https://${server}" -o /dev/null; then
        has_connectivity=true
        break
      fi
    elif command_exists wget; then
      if wget --timeout=30 --tries=1 -q --spider "https://${server}"; then
        has_connectivity=true
        break
      fi
    fi
  done
  
  if [ "$has_connectivity" = false ]; then
    log "WARNING: Network connectivity issues detected. This may affect installation."
  else
    log "Network connectivity confirmed."
  fi
}

# The `python` stage (code review round 1, R1): this script owns the same stage
# macOS gets from `managed-python.ts` and Windows from its own marker - finding
# (and, where there is none, refusing to guess about) the interpreter everything
# below runs on. Without it the panel opened on "Step 2 of 4" with the rail's
# first row never lit. `|LO1:` lines are the app's milestone vocabulary
# (`src/shared/install-progress.ts`), matched on the WHOLE line.
#
# THE MARKER PRECEDES THE CONNECTIVITY PROBE (code review round 2, N-2, whose
# whole complaint was that the stage is announced after it): that probe can spend
# up to 2 x 30 s on a dead network, and it is the first work this stage does - so
# the panel says "Getting ready" while it waits instead of showing a step with no
# clock and no estimate for a minute.
echo "|LO1:python"
check_connectivity

if [ -n "${PYTHON_BIN:-}" ]; then
  log "Using Python executable provided by installer: ${PYTHON_BIN}"
  # Verify the provided Python binary works on this architecture
  if ! is_valid_python_binary "${PYTHON_BIN}"; then
    log "Warning: The provided Python binary is not compatible with this system architecture."
    log "Will attempt to find a system Python installation instead."
    PYTHON_BIN=""
  fi
fi

# If PYTHON_BIN is empty or invalid, try to find a suitable Python installation
if [ -z "${PYTHON_BIN:-}" ] || ! is_valid_python_binary "${PYTHON_BIN:-}"; then
  # Try to find a suitable Python installation
  log "Looking for a suitable Python installation..."
  
  # Try multiple possible locations to find Python
  POSSIBLE_PYTHON_PATHS=(
    # System paths first (more likely to be compatible with current architecture)
    "/usr/local/bin/python3.12"
    "/usr/bin/python3.12"
    "/usr/local/bin/python3"
    "/usr/bin/python3"
    # From environment variable (set by the installer)
    "${ELECTRON_RESOURCE_PATH:-}/python/bin/python3"
    # Development paths
    "$(dirname "$0")/../../../resources/python/bin/python3"
    "$(pwd)/resources/python/bin/python3"
  )

  # ...AND THEN WHATEVER `PATH` OFFERS, which is the half this probe used to
  # ignore entirely.
  #
  # WHY IT MATTERS, stated as the user story rather than as a rule: Python 3.12
  # on Linux usually arrives from a version manager (pyenv, mise, asdf, uv) or a
  # Homebrew/Linuxbrew prefix, and every one of those puts its interpreter
  # somewhere this list does not name while putting it on `PATH`. The list above
  # is what the app's own CI runner has (Ubuntu's `/usr/bin/python3`), so the gap
  # was invisible there and the report on the user's machine was the wrong one:
  # "No suitable Python installation found (version 3.12 or higher required).
  # Please install Python 3.12 or higher" - about a machine that had 3.12
  # installed and working, sending them to reinstall what they already had.
  #
  # APPENDED, NOT PREPENDED. A version manager on `PATH` can point at any minor
  # version, and the fixed list above is the more predictable of the two where it
  # resolves at all; the version and architecture checks in the loop below are
  # unchanged and still decide, so an entry added here is a candidate and never
  # an answer.
  for python_name in python3.12 python3 python; do
    resolved_python="$(command -v "${python_name}" 2>/dev/null || true)"
    if [ -z "${resolved_python}" ]; then
      continue
    fi
    # Deduplicated by hand: a repeated candidate costs a python spawn each and
    # repeats its own "below the required version" line, which reads as several
    # separate problems rather than one machine being looked at three times.
    already_listed=false
    for listed_path in "${POSSIBLE_PYTHON_PATHS[@]}"; do
      if [ "${listed_path}" = "${resolved_python}" ]; then
        already_listed=true
        break
      fi
    done
    if [ "${already_listed}" = false ]; then
      POSSIBLE_PYTHON_PATHS+=("${resolved_python}")
    fi
  done

  # Find the first Python that exists and is version 3.12+ and works on this architecture
  PYTHON_BIN=""
  for path in "${POSSIBLE_PYTHON_PATHS[@]}"; do
    # Skip empty paths that might come from unset environment variables
    if [ -z "${path}" ]; then
      continue
    fi
    
    if is_valid_python_binary "${path}"; then
      # Check Python version
      if PY_VERSION=$("${path}" -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')" 2>/dev/null); then
        MAJOR=$(echo "${PY_VERSION}" | cut -d. -f1)
        MINOR=$(echo "${PY_VERSION}" | cut -d. -f2)
        if [ "${MAJOR}" -eq 3 ] && [ "${MINOR}" -ge 12 ]; then
          PYTHON_BIN="${path}"
          log "Found suitable Python ${PY_VERSION} at ${path}"
          break
        else
          log "Python at ${path} is version ${PY_VERSION}, which is below the required 3.12+"
        fi
      fi
    else
      if [ -f "${path}" ]; then
        log "Python at ${path} exists but is not compatible with this system architecture"
      fi
    fi
  done

  # If we couldn't find a suitable Python, exit with error
  if [ -z "${PYTHON_BIN:-}" ]; then
    # WHAT WAS SEARCHED IS PART OF THE DIAGNOSIS, and printing it is the second
    # half of the fix above: the sentence this used to end with told a user who
    # already had 3.12 to install it. Naming the paths makes the two real cases
    # tell themselves apart - nothing is installed, or something is installed and
    # this process cannot see it - and each of those has its own remedy.
    log "No suitable Python 3.12+ was found. Checked: ${POSSIBLE_PYTHON_PATHS[*]}"
    error_exit "No Python 3.12+ found: not in the standard locations and not on this process's PATH. Install Python 3.12 or higher (https://www.python.org/downloads/), or make an existing 3.12+ visible on this process's PATH."
  fi
fi

echo "Using Python: $PYTHON_BIN"
"$PYTHON_BIN" --version || {
  echo "Error: Failed to run Python. Please ensure it is executable and accessible."
  echo "System architecture: $(uname -m)"
  echo "Python binary architecture: $(file "$PYTHON_BIN" 2>/dev/null || echo 'Unable to determine')"
  exit 1
}

# Detect the Linux distribution to provide specific instructions
if command_exists lsb_release; then
  DISTRO=$(lsb_release -is)
  DISTRO_VERSION=$(lsb_release -rs)
  echo "Detected Linux distribution: $DISTRO $DISTRO_VERSION"
elif [ -f /etc/os-release ]; then
  DISTRO=$(grep -oP '(?<=^ID=).+' /etc/os-release | tr -d '"')
  DISTRO_VERSION=$(grep -oP '(?<=^VERSION_ID=).+' /etc/os-release | tr -d '"')
  echo "Detected Linux distribution: $DISTRO $DISTRO_VERSION"
else
  DISTRO="unknown"
  echo "Unable to detect Linux distribution"
fi

# Check if Python has venv module and ensurepip available
log "Checking for venv module and ensurepip availability..."
VENV_AVAILABLE=0
ENSUREPIP_AVAILABLE=0

"${PYTHON_BIN}" -c "import venv" > /dev/null 2>&1 || VENV_AVAILABLE=1
"${PYTHON_BIN}" -c "import ensurepip" > /dev/null 2>&1 || ENSUREPIP_AVAILABLE=1

# If venv is still not available, try to use virtualenv as a fallback
if [ $VENV_AVAILABLE -ne 0 ]; then
  echo "venv module is not available. Checking for virtualenv as an alternative..."
  
  # Check if virtualenv is already installed
  if "$PYTHON_BIN" -c "import virtualenv" > /dev/null 2>&1; then
    echo "virtualenv is available, will use it instead of venv"
  else
    echo "ERROR: Neither venv nor virtualenv is available."
    echo "Python 3.12 and venv should be installed as package dependencies."
    echo "Please ensure Python 3.12 and venv are properly installed on your system."
    exit 1
  fi
fi

# --- The installer this script prefers: the app's own bundled uv ---------------
#
# Same shape as the macOS script, and for the same reasons: uv resolves and
# fetches in parallel - measured there, cold cache, three runs each, same
# interpreter: uv's package install is 12.8-16.1 s against pip's 33.0-40.7 s,
# plus the 2.3-2.8 s pip self-upgrade this path skips, so 1.5-2.8x across two
# operators rather than the "14.8 s against 128.9 s" quoted here before that
# reading was withdrawn (`docs/BUILD.md` has the full set). The pip path below is
# unchanged and runs whenever uv is absent or cannot do the job, and pip STAYS in
# the venv because the app's backend-update path runs `<venv>/bin/python -m pip
# install --upgrade local-operator` inside this same environment - which is why
# the environment must keep pip, and NOT a reason to avoid `uv venv`: bare
# `uv venv` leaves no pip at all, `uv venv --seed` does, and `--seed` is what the
# creation below passes.
#
# RESOLVED HERE, ABOVE THE ENVIRONMENT, because uv builds the environment too
# now (first-run onboarding, Q13), exactly as it already did on macOS: the
# creation below tries `uv venv --seed` first and falls through to the venv
# module, then virtualenv, then the minimal bootstrap - every path that shipped
# before is still behind it.
#
# Nothing here searches PATH for a uv: an installed uv is a version and a
# configuration nobody in this repository chose. `LOCAL_OPERATOR_UV_BIN` is the
# app's own answer (`src/main/backend/uv-tool.ts`).
UV_BIN="${LOCAL_OPERATOR_UV_BIN:-}"

# Drop every UV_* variable the launching environment carried. Measured on uv
# 0.12.17: a user-level `uv.toml` naming an unreachable index is obeyed by
# `uv pip install` and ignored with `UV_NO_CONFIG=1`; an ambient `UV_INDEX_URL`
# changes where packages come from, while `PIP_INDEX_URL` does not affect uv at
# all. A name list would drift the day uv adds a variable - the namespace cannot.
#
# IT RUNS BEFORE THE SETTINGS BELOW ARE SET: a sweep after them takes them away,
# and an empty `UV_CACHE_DIR` makes uv exit 2 with `a value is required for
# '--cache-dir <CACHE_DIR>'` rather than falling back to a default.
for uv_ambient in $(env | sed -n 's/^\(UV_[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$uv_ambient"
done

# The cache lives under the app's own support directory rather than the user's
# shared `~/.cache/uv`, and is handed to uv per invocation rather than exported.
# It persists (~118 MB for a full install, measured on macOS) and nothing else
# reads it today; it is what makes a retry converge in seconds rather than tens
# of seconds.
UV_CACHE_DIR="${APP_DATA_DIR}/uv-cache"

# Is the handed-down uv something we can actually run?
uv_is_usable() {
  [ -n "${UV_BIN}" ] && [ -x "${UV_BIN}" ] && "${UV_BIN}" --version >/dev/null 2>&1
}

# UV_NO_CONFIG: never read `pyproject.toml`/`uv.toml`, wherever they are.
# UV_PYTHON_DOWNLOADS=never: this install uses the interpreter it was handed and
# never fetches another.
# UV_SYSTEM_CERTS: trust the PLATFORM trust store, not only the root bundle uv
# ships. Off by default, which is the default this line changes; `--system-certs`
# is the same setting spelled as a flag in the bundled uv 0.12.17.
#
# WHY: on a network that inspects TLS the root lives in the platform store (here,
# `/etc/ssl/certs`), and uv does not read that store by default - it fails the
# handshake against the roots compiled into it. uv names this remedy itself when
# it fails: "Consider enabling use of system TLS certificates with the
# `--system-certs` command-line flag". Nothing here passed it, so the failure
# went to the fallback and the user was told to check a network that was working
# for every other application on the machine.
#
# AND WHY THE PIP FALLBACK IS HANDED NO CA SETTING: pip 24.2 and newer read the
# platform store by default, in addition to the Mozilla bundle they ship
# (`truststore`, "always on since 24.2"), and every pip these installs produce
# is newer than that - uv's own seed and the bundled interpreter's ensurepip
# alike - so a root added to `/etc/ssl/certs` is trusted by BOTH clients and no
# `PIP_CERT`/`SSL_CERT_FILE` is needed. The note this replaces claimed the
# opposite (the fallback "resolves against certifi"; "neither client" would see
# the store), which was true only of pip before 24.2; corrected rather than
# deleted so it is not restored (review round 1, R1-2). The one shape it does
# not cover is a dev checkout on a system python old enough to predate
# truststore.
#
# IT CANNOT MAKE THINGS WORSE: every uv call below is already followed by the pip
# fallback on a non-zero exit, so a platform store that cannot be read costs one
# failed uv attempt and then the path that shipped before uv was bundled.
uv_run() {
  UV_NO_CONFIG=1 UV_PYTHON_DOWNLOADS=never UV_SYSTEM_CERTS=1 \
    UV_CACHE_DIR="${UV_CACHE_DIR}" \
    "${UV_BIN}" "$@"
}

# Create virtual environment if it doesn't exist
if [ ! -d "$VENV_PATH" ]; then
  echo "|LO1:environment"
  echo "Creating virtual environment at $VENV_PATH..."
  # Remove any potentially corrupted virtual environment
  if [ -e "$VENV_PATH" ]; then
    echo "Removing existing but potentially corrupted venv directory..."
    rm -rf "$VENV_PATH"
  fi
  
  # Make sure parent directory exists and is writable
  mkdir -p "$(dirname "$VENV_PATH")"
  
  # Try different methods to create a virtual environment
  VENV_CREATE_STATUS=1
  
  # uv first (first-run onboarding, Q13): `uv venv --seed` builds the
  # environment AND seeds pip from uv's cache in about a second, where the venv
  # module runs ensurepip's bundled wheel through a full pip install. Measured on
  # macOS with the same pinned uv: 1.2 s for the whole environment phase. The
  # interpreter is the one this script already validated, and `uv_run` keeps
  # UV_PYTHON_DOWNLOADS=never, so uv cannot swap in a Python of its own.
  # A uv that cannot run or fails falls through to every path below, unchanged;
  # the `rm` removes only what this attempt made (the guard above proved the
  # path absent a moment ago).
  if uv_is_usable; then
    echo "Creating virtual environment with uv ($("${UV_BIN}" --version 2>/dev/null || echo 'version unavailable'))..."
    if uv_run venv --seed --python "$PYTHON_BIN" "$VENV_PATH"; then
      VENV_CREATE_STATUS=0
    else
      echo "WARNING: the bundled uv could not create the environment (exit $?); retrying with the interpreter's own venv module."
      rm -rf "$VENV_PATH"
    fi
  fi

  # Then the venv module, if available
  if [ $VENV_CREATE_STATUS -ne 0 ] && [ $VENV_AVAILABLE -eq 0 ] && [ $ENSUREPIP_AVAILABLE -eq 0 ]; then
    echo "Creating virtual environment using venv module..."
    "$PYTHON_BIN" -m venv "$VENV_PATH"
    VENV_CREATE_STATUS=$?
  fi
  
  # If venv failed, try virtualenv
  if [ $VENV_CREATE_STATUS -ne 0 ]; then
    echo "venv creation failed with status $VENV_CREATE_STATUS. Falling back to virtualenv..."
    if command_exists virtualenv; then
      virtualenv -p "$PYTHON_BIN" "$VENV_PATH"
      VENV_CREATE_STATUS=$?
    elif "$PYTHON_BIN" -m pip list | grep -q virtualenv; then
      "$PYTHON_BIN" -m virtualenv -p "$PYTHON_BIN" "$VENV_PATH"
      VENV_CREATE_STATUS=$?
    else
      echo "ERROR: Both venv and virtualenv are unavailable or failed."
      echo "Python 3.12 and venv should be installed as package dependencies."
      echo "Please ensure Python 3.12 and venv are properly installed on your system."
      echo "You can install Python 3.12 from https://www.python.org/downloads/"
      exit 1
    fi
  fi
  
  # Check if virtual environment creation was successful
  if [ $VENV_CREATE_STATUS -ne 0 ]; then
    log "ERROR: Failed to create virtual environment. Exit code: $VENV_CREATE_STATUS"
    log "Virtual environment path: $VENV_PATH"
    log "Python binary used: $PYTHON_BIN"
    ls -la "$(dirname "$VENV_PATH")" || true
    log "Python executable permissions:"
    ls -la "$PYTHON_BIN" || true
    
    # Check for common issues
    log "Checking for common virtual environment creation issues..."
    
    # Check disk space
    df -h "$(dirname "$VENV_PATH")" || true
    
    # Check if directory is writable
    if [ ! -w "$(dirname "$VENV_PATH")" ]; then
      log "ERROR: Directory $(dirname "$VENV_PATH") is not writable"
    fi
    
    # Try to create a minimal virtual environment manually as a last resort
    log "Attempting to create a minimal virtual environment manually..."
    mkdir -p "$VENV_PATH/bin" || error_exit "Could not create directory $VENV_PATH/bin"
    echo "#!/bin/bash" > "$VENV_PATH/bin/activate"
    echo "export VIRTUAL_ENV=\"$VENV_PATH\"" >> "$VENV_PATH/bin/activate"
    echo "export PATH=\"$VENV_PATH/bin:\$PATH\"" >> "$VENV_PATH/bin/activate"
    echo "unset PYTHONHOME" >> "$VENV_PATH/bin/activate"
    chmod +x "$VENV_PATH/bin/activate" || error_exit "Could not set execute permissions on activate script"
    
    # Create symlinks to the system Python
    ln -sf "$PYTHON_BIN" "$VENV_PATH/bin/python" || log "WARNING: Failed to create symlink for python"
    ln -sf "$PYTHON_BIN" "$VENV_PATH/bin/python3" || log "WARNING: Failed to create symlink for python3"
    
    # Try to bootstrap pip
    log "Bootstrapping pip in the minimal virtual environment..."
    if command_exists curl; then
      curl -s --fail --connect-timeout 10 --max-time 60 https://bootstrap.pypa.io/get-pip.py -o "$APP_DATA_DIR/get-pip.py" || log "WARNING: Failed to download get-pip.py"
    elif command_exists wget; then
      wget -q --timeout=30 --tries=1 -O "$APP_DATA_DIR/get-pip.py" https://bootstrap.pypa.io/get-pip.py || log "WARNING: Failed to download get-pip.py"
    else
      log "ERROR: Neither curl nor wget available to download get-pip.py"
      error_exit "Installation cannot continue without being able to download pip"
    fi
    
    # shellcheck disable=SC1090
    source "$VENV_PATH/bin/activate" && python "$APP_DATA_DIR/get-pip.py" --no-warn-script-location
    
    if [ ! -f "$VENV_PATH/bin/pip" ]; then
      error_exit "Failed to create even a minimal virtual environment."
    else
      log "Created a minimal virtual environment as a fallback."
    fi
  else
    log "Successfully created virtual environment"
  fi
fi

# Verify the virtual environment structure
echo "Verifying virtual environment structure..."
if [ ! -f "$VENV_PATH/bin/python" ]; then
  echo "Python executable missing in virtual environment, creating symlink..."
  ln -sf "$PYTHON_BIN" "$VENV_PATH/bin/python"
fi

if [ ! -f "$VENV_PATH/bin/pip" ]; then
  echo "pip missing in virtual environment, attempting to bootstrap it..."
  curl -s --fail --connect-timeout 10 --max-time 60 https://bootstrap.pypa.io/get-pip.py -o "$APP_DATA_DIR/get-pip.py"
  "$VENV_PATH/bin/python" "$APP_DATA_DIR/get-pip.py" --no-warn-script-location
  
  if [ ! -f "$VENV_PATH/bin/pip" ]; then
    echo "ERROR: Failed to bootstrap pip in the virtual environment"
    exit 1
  fi
fi

echo "Virtual environment structure verified"

# --- The package install: uv when there is one, pip otherwise ------------------
#
# uv was resolved above the environment (see there); pip is the fallback.
# Activate virtual environment and install local-operator
echo "Installing local-operator in virtual environment..."
source "$VENV_PATH/bin/activate"

# Check network connectivity to PyPI. A DIAGNOSTIC, not a gate: the install below
# decides whether it can proceed.
#
# What this answers, stated precisely because an earlier version of this comment
# claimed more than the flags buy: "did a TLS fetch to PyPI's JSON API complete,
# and did the answer come back as JSON?". `--fail` turns an HTTP ERROR status
# into a non-zero exit, and does NOT notice a captive portal answering 200 with
# its own HTML page (measured: a portal-shaped 200 exits 0 with and without the
# flag). Both spellings therefore check the CONTENT TYPE as well, since a portal
# that reports "reachable" while pip is about to fail is the false negative this
# warning exists to catch: curl through `-w '%{content_type}'`, and wget through
# the response headers `-S` prints (`-S`/`--server-response` is in BusyBox's wget
# since 2017 as well as GNU's, which is the wget a system without curl has).
#
# What the content type does NOT prove, stated so this paragraph is not read as
# more than it says: a proxy answering 200 with `application/json` and an error
# body (`{"detail":"blocked by proxy policy"}`) is silent here, because the
# answer did come back as JSON. Only parsing the body - a fetch of PyPI's own
# payload shape - would tell those apart, and a diagnostic that costs a parse is
# not what stands in front of an install.
#
# Two bounds, two jobs: the connect bound ends a black-hole network, the total
# stops a connected-but-stalled peer. Both must be POSITIVE - `--max-time 0` and
# `--timeout=0` disable the bound rather than making it immediate on both curl and
# wget. 30 rather than 10 because the total must not fire on a slow-but-working
# link: a working endpoint that answered in 15s tripped a 10s bound and printed
# this warning on an install that then succeeded.
echo "Checking network connectivity to PyPI..."
if command_exists curl; then
  PYPI_PROBE_CONTENT_TYPE=$(curl -s --fail --connect-timeout 5 --max-time 30 -o /dev/null -w '%{content_type}' https://pypi.org/pypi/local-operator/json) || PYPI_PROBE_CONTENT_TYPE=""
  if [[ "${PYPI_PROBE_CONTENT_TYPE}" != application/json* ]]; then
    echo "WARNING: Could not reach PyPI. Network connectivity issues might prevent installation."
  fi
elif command_exists wget; then
  # The headers are captured into a variable and matched with a here-string
  # rather than piped into `grep -q`: `-q` exits on the first match, the closed
  # pipe gives wget SIGPIPE, and the script runs under `set -o pipefail`, so a
  # WORKING link printed this warning whenever the match landed before wget had
  # finished writing its headers. The piped shape was this remediation's own - the
  # first fix piped it and was measured warning 1 time in 20 against real PyPI
  # (and 1 in 20 against a healthy local endpoint) while this shape warns 0 in 40
  # with the same flags - so the trap is recorded here because it is one line away
  # from being reintroduced, not because the released script ever shipped it.
  PYPI_PROBE_HEADERS=$(wget -q -S --spider --timeout=30 --tries=1 https://pypi.org/pypi/local-operator/json 2>&1) || PYPI_PROBE_HEADERS=""
  if ! grep -qi '^ *content-type: application/json' <<< "$PYPI_PROBE_HEADERS"; then
    echo "WARNING: Could not reach PyPI. Network connectivity issues might prevent installation."
  fi
fi

# --- Progress markers -------------------------------------------------------
# One whole line per phase, read by the app and shown in the setup window. The
# app matches the ENTIRE line (`|LO1:<phase>`, see src/shared/install-progress.ts)
# and never a substring, so a marker has to stand alone: do not wrap it in
# other text, do not re-indent it into a longer sentence, and do not emit one
# for work this script does not actually do. A missing marker leaves the window
# on its previous step, which is the honest failure; a marker a log line also
# happens to produce is a wrong step presented as a measurement.
#
# WHY THE SCRIPT AND NOT ONLY THE APP: the install below is minutes of work on a
# cold machine, and the app cannot see inside the venv it is about to create -
# this is the only process that knows when the environment exists and when the
# download starts.
echo "|LO1:components"
UV_INSTALLED=false
if uv_is_usable; then
  echo "Installing local-operator with uv ($("${UV_BIN}" --version 2>/dev/null || echo 'version unavailable'))..."
  # No `pip install --upgrade pip` on this path: uv does not use pip.
  if uv_run pip install --python "${VENV_PATH}/bin/python" --upgrade local-operator; then
    UV_INSTALLED=true
    echo "local-operator installation with uv successful"
  else
    # The exit code matters here for the same reason it does on macOS: the
    # fallback is deliberately forgiving, so this line is the only evidence that
    # a bundled uv is present and failing for every user (QA Q2).
    UV_STATUS=$?
    echo "WARNING: the bundled uv is present but its install failed (exit ${UV_STATUS}); retrying with pip, which is what this script used before uv was bundled."
  fi
else
  if [ -n "${UV_BIN}" ]; then
    # Present but not runnable - the wrong architecture for this machine, a
    # truncated copy, a mount that lost the execute bit. Named apart from the
    # absent case below because the two are different facts about the install
    # (the Windows script has the same split, and this line's absence is how a
    # staged-for-the-wrong-arch uv reads as "nothing was staged"): both fall
    # back to pip, and only this one is a defect in what was delivered.
    echo "Bundled uv at ${UV_BIN} could not be run on this machine; installing with pip."
  else
    echo "Bundled uv not available (LOCAL_OPERATOR_UV_BIN=${UV_BIN:-unset}); installing with pip."
  fi
fi

if [ "${UV_INSTALLED}" != true ]; then
  # No pip self-upgrade and no `--verbose`, for the reasons the macOS script
  # gives beside the same lines (first-run onboarding, Q4/Q13): an extra
  # resolve-and-download that changes nothing, and output nobody reads.
  echo "Installing local-operator package..."
  if python -m pip install --upgrade local-operator; then
    :
  else
    PIP_INITIAL_STATUS=$?
    echo "WARNING: Initial pip install failed (exit ${PIP_INITIAL_STATUS}); retrying once with eager dependency upgrade and fresh cache..."
    python -m pip install --upgrade --upgrade-strategy eager --force-reinstall --no-cache-dir local-operator || {
      echo "ERROR: Failed to install local-operator package. Exit code: $?"
      echo "Python version:"
      python --version
      echo "pip version:"
      pip --version
      echo "Available pip packages:"
      pip list
      exit 1
    }
  fi
fi
echo "local-operator installation successful"

# Fast isolated dependency consistency + in-process ASGI /health check.
# Catches both metadata dependency conflicts and broken transitive releases
# (such as opentelemetry-api 1.46.0 breaking fastapi 0.165.1 on /health while
# `local-operator --version` still exits 0). Runs against a synthetic temp
# HOME/config directory so user state is never touched.
verify_backend_runtime() {
  local verify_home
  verify_home=$(mktemp -d "${TMPDIR:-/tmp}/local-operator-verify-XXXXXX")
  local verify_status=0
  HOME="${verify_home}" \
  TMPDIR="${verify_home}" \
  LOCAL_OPERATOR_HOME="${verify_home}/.local-operator" \
  LOCAL_OPERATOR_CONFIG_DIR="${verify_home}/config" \
  XDG_CONFIG_HOME="${verify_home}/config" \
  XDG_CACHE_HOME="${verify_home}/cache" \
  XDG_DATA_HOME="${verify_home}/data" \
  "${VENV_PATH}/bin/python" -I -B -c '
import asyncio, importlib.metadata as md, re, sys
try:
    from packaging.requirements import Requirement
    from packaging.utils import canonicalize_name
except ImportError:
    Requirement = None
    canonicalize_name = None

if Requirement is not None and canonicalize_name is not None:
    installed = {}
    for dist in md.distributions():
        name = dist.metadata.get("Name")
        ver = dist.version
        if name and ver:
            installed[canonicalize_name(name)] = (name, ver)
    issues = []
    for dist in md.distributions():
        dist_name = dist.metadata.get("Name")
        dist_ver = dist.version
        if not dist_name:
            continue
        for req_str in (dist.requires or []):
            try:
                req = Requirement(req_str)
            except Exception:
                continue
            if req.marker:
                if re.search(r"\bextra\b", str(req.marker)):
                    continue
                try:
                    if not req.marker.evaluate():
                        continue
                except Exception:
                    continue
            key = canonicalize_name(req.name)
            if key not in installed:
                issues.append(f"{dist_name} {dist_ver} requires {req.name}{req.specifier}, which is not installed")
            elif req.specifier:
                inst_name, inst_ver = installed[key]
                try:
                    if not req.specifier.contains(inst_ver, prereleases=True):
                        issues.append(f"{dist_name} {dist_ver} has requirement {req.name}{req.specifier}, but you have {inst_name} {inst_ver}")
                except Exception:
                    continue
    if issues:
        unique = sorted(set(issues))
        summary = "; ".join(unique[:10])
        if len(unique) > 10:
            summary += f"; ... and {len(unique) - 10} more"
        sys.stderr.write(f"Backend dependency conflict detected: {summary}\n")
        sys.exit(1)

from local_operator.server.app import app

async def check_health():
    status = None
    body = bytearray()
    sent = False
    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": b"", "more_body": False}
        return {"type": "http.disconnect"}
    async def send(message):
        nonlocal status
        if message["type"] == "http.response.start":
            status = message["status"]
        elif message["type"] == "http.response.body":
            if len(body) < 1024:
                body.extend(message.get("body", b"")[:1024 - len(body)])
    scope = {
        "type": "http",
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/health",
        "raw_path": b"/health",
        "query_string": b"",
        "headers": [(b"host", b"127.0.0.1"), (b"accept", b"application/json")],
        "client": ("127.0.0.1", 0),
        "server": ("127.0.0.1", 8000),
        "root_path": "",
    }
    await app(scope, receive, send)
    if status != 200:
        detail = body.decode("utf-8", "replace").strip()
        msg = f"Backend ASGI /health check returned HTTP {status}"
        if detail:
            msg += f": {detail}"
        sys.stderr.write(msg + "\n")
        sys.exit(1)

asyncio.run(check_health())
' || verify_status=$?
  rm -rf "${verify_home}"
  return "${verify_status}"
}

rescue_reinstall_backend() {
  if uv_is_usable; then
    log "Attempting clean rescue reinstall with uv (--reinstall --refresh --no-cache)..."
    if uv_run pip install --python "${VENV_PATH}/bin/python" --reinstall --refresh --no-cache local-operator; then
      return 0
    else
      local uv_rescue_status=$?
      log "WARNING: uv rescue reinstall failed (exit ${uv_rescue_status}); falling back to pip eager rescue reinstall..."
    fi
  fi
  log "Attempting clean rescue reinstall with pip (--upgrade-strategy eager --force-reinstall --no-cache-dir)..."
  "${VENV_PATH}/bin/python" -m pip install --upgrade --upgrade-strategy eager --force-reinstall --no-cache-dir local-operator
}

# Verify installation
if [ -f "$VENV_PATH/bin/local-operator" ]; then
  log "Local Operator backend installed successfully!"
  
  # Show more information about the installed binary
  ls -la "$VENV_PATH/bin/local-operator" || true
  file "$VENV_PATH/bin/local-operator" 2>/dev/null || log "Note: 'file' command not available"
  
  # Try to run the version command with full error output; record failure rather
  # than skipping rescue when runtime verification alone happens to pass.
  log "Testing local-operator binary..."
  VERSION_OK=true
  if "$VENV_PATH/bin/local-operator" --version; then
    :
  else
    VERSION_STATUS=$?
    VERSION_OK=false
    log "ERROR: local-operator binary exists but failed to execute. Exit code: ${VERSION_STATUS}"
    log "Binary details:"
    file "$VENV_PATH/bin/local-operator" 2>/dev/null || log "Note: 'file' command not available"
    log "Binary permissions:"
    ls -la "$VENV_PATH/bin/local-operator" || true
    log ""
    log "This could be due to missing dependencies or architecture incompatibility."
    log "Try running the binary manually to see specific errors."
    
    # Don't exit here - let the verification + rescue step below attempt repair
    log "WARNING: Binary version check failed; proceeding to dependency/health verification and rescue."
  fi

  log "Verifying backend dependencies and ASGI /health..."
  RUNTIME_OK=true
  if verify_backend_runtime; then
    :
  else
    RUNTIME_OK=false
  fi

  if [ "${VERSION_OK}" != true ] || [ "${RUNTIME_OK}" != true ]; then
    log "WARNING: Backend verification failed (version_ok=${VERSION_OK}, runtime_ok=${RUNTIME_OK}); attempting one clean rescue reinstall..."
    rescue_reinstall_backend || error_exit "Rescue reinstall of local-operator failed."
    "$VENV_PATH/bin/local-operator" --version || error_exit "local-operator binary failed after rescue reinstall."
    verify_backend_runtime || error_exit "Backend dependency/health verification still failed after rescue reinstall."
  fi
  log "Backend dependency and ASGI /health verification passed."
  
  # Create a summary of the installation
  SUMMARY_FILE="${APP_DATA_DIR}/installation-summary-${TIMESTAMP}.txt"
  {
    echo "=== Local Operator Backend Installation Summary ==="
    echo "Timestamp: $(date)"
    echo "Python Version: $("${PYTHON_BIN}" --version 2>&1)"
    echo "Virtual Environment: ${VENV_PATH}"
    echo "Binary Location: ${VENV_PATH}/bin/local-operator"
    echo "To activate the virtual environment, run: source ${VENV_PATH}/bin/activate"
    echo "To test the installation, run: ${VENV_PATH}/bin/local-operator --version"
    echo "Log file: ${LOG_FILE}"
    echo "=================================================="
  } > "${SUMMARY_FILE}"
  
  log "Installation summary saved to: ${SUMMARY_FILE}"
else
  log "Error: Failed to install Local Operator backend. Binary not found."
  log "Contents of bin directory:"
  ls -la "$VENV_PATH/bin/" || true
  log "Check the log file for details: ${LOG_FILE}"
  error_exit "Installation failed. Binary not installed properly."
fi

log "Installation completed successfully at $(date)"

# Clean up temporary files now that installation is complete
cleanup

# Print final instructions
log ""
log "=== INSTALLATION COMPLETE ==="
log "You can now use the Local Operator backend by running: ${VENV_PATH}/bin/local-operator"
log "Installation directory: ${VENV_PATH}"
log "Log file: ${LOG_FILE}"
log "================================"
