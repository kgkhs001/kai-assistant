#!/bin/bash
# Installs the assistant (Kairo by default) on this Mac. Safe to re-run; it never deletes your data in ~/.jarvis.
#   bash mac/install.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
JHOME="${JARVIS_HOME:-$HOME/.jarvis}"
UID_="$(id -u)"

# Progress also goes to ~/.jarvis/logs/install.log, so a failed install can be diagnosed afterwards.
mkdir -p "$JHOME/logs"
ILOG="$JHOME/logs/install.log"
printf 'install started %s (%s)\n' "$(date)" "$ROOT" > "$ILOG" 2>/dev/null || true
log() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*" >> "$ILOG" 2>/dev/null || true; }
trap 'log "FAILED at line $LINENO: $BASH_COMMAND"' ERR
trap 'log "exit $?"' EXIT

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; log "== $*"; }
note() { printf '  %s\n' "$*"; log "   $*"; }
PORT="${JARVIS_PORT:-4141}"
render() { sed -e "s|__NODE__|$NODE|g" -e "s|__NODEDIR__|$NODEDIR|g" -e "s|__ROOT__|$ROOT|g" -e "s|__HOME__|$HOME|g" -e "s|__JHOME__|$JHOME|g" -e "s|__PORT__|$PORT|g" -e "s|__APPBIN__|${APPBIN:-}|g" "$1"; }
agent() { # agent <label> <template>: (re)install a LaunchAgent
  local plist="$HOME/Library/LaunchAgents/$1.plist"
  launchctl bootout "gui/$UID_/$1" >/dev/null 2>&1 || true
  render "$2" > "$plist"
  # bootout returns before the old service has gone, and bootstrap fails with an I/O error until it has. Falling through
  # to a plain launch would leave the app running with nothing to restart it, so wait it out.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    launchctl bootstrap "gui/$UID_" "$plist" 2>/dev/null && return 0
    sleep 1
  done
  launchctl load -w "$plist"
}

[ "$(uname)" = "Darwin" ] || { echo "This installer is for macOS."; exit 1; }

# ---------- 1. Node ----------
if ! command -v node >/dev/null 2>&1; then
  export NVM_DIR="$HOME/.nvm"
  [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 || true
fi
NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "Node.js 20+ is required. Install it with: brew install node"; exit 1; }
NODE="$(cd "$(dirname "$NODE")" && pwd -P)/node"
MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[ "$MAJOR" -ge 20 ] || { echo "Node $("$NODE" -v) is too old (need 20+). With nvm: nvm install 22 && nvm alias default 22"; exit 1; }
NODEDIR="$(dirname "$NODE")"
NPM="$NODEDIR/npm"
[ -x "$NPM" ] || NPM="$(command -v npm)"
note "Using Node $("$NODE" -v) at $NODE"

# ---------- 2. Build ----------
# Dependencies are reinstalled only when package.json / package-lock.json (or Node) change, so updates are quick.
DEPS_HASH="$(cat package.json package-lock.json 2>/dev/null | shasum -a 256 | cut -c1-16)-$("$NODE" -v)"
if [ -d node_modules ] && [ "$(cat node_modules/.kairo-deps 2>/dev/null)" = "$DEPS_HASH" ]; then
  note "Dependencies are up to date."
else
  bold "Installing dependencies (includes the Claude engine, ~230 MB)…"
  "$NPM" install --no-fund --no-audit 2>&1 | tee "$JHOME/logs/npm-install.log"
  echo "$DEPS_HASH" > node_modules/.kairo-deps
fi
bold "Building the engine"
"$NPM" run build --silent 2>&1 | tee -a "$JHOME/logs/npm-install.log"

# ---------- 2b. The native core (Rust) ----------
# A small program the engine keeps beside it: it watches memory and Kai's own processes and says how much may run,
# and makes memory's vectors (src/core.ts, core/). Never fatal: without it the engine runs by the old rules.
# Rebuilt only when its source changes.
CARGO=""
if [ -f core/Cargo.toml ]; then
  # Not just PATH: mac/find-cargo.sh looks where Rust really ends up (Homebrew, ~/.cargo, rustup's own toolchains).
  CARGO="$(bash mac/find-cargo.sh 2>/dev/null || true)"
  CORE_HASH="$( (cat core/Cargo.toml core/Cargo.lock core/src/*.rs 2>/dev/null || true) | shasum -a 256 | cut -c1-16)"
  if [ -x "$JHOME/bin/kai-core" ] && [ "$(cat "$JHOME/bin/.kai-core.hash" 2>/dev/null)" = "$CORE_HASH" ]; then
    note "The native core is up to date."
  elif [ -n "$CARGO" ]; then
    bold "Building the native core (Rust; the first build takes about a minute)"
    mkdir -p "$JHOME/logs"
    if (cd core && echo "cargo: $CARGO ($("$CARGO" --version 2>&1))" && PATH="$(dirname "$CARGO"):$PATH" "$CARGO" build --release --locked) > "$JHOME/logs/core-build.log" 2>&1; then
      mkdir -p "$JHOME/bin"
      # A fresh file, then moved into place: the engine may be running the old one right now.
      cp core/target/release/kai-core "$JHOME/bin/kai-core.new" && mv -f "$JHOME/bin/kai-core.new" "$JHOME/bin/kai-core"
      echo "$CORE_HASH" > "$JHOME/bin/.kai-core.hash"
      note "Built $("$JHOME/bin/kai-core" --version 2>/dev/null || echo kai-core)."
    else
      note "The native core didn't build (see ~/.jarvis/logs/core-build.log), so Kai runs by the old rules: nothing else is affected."
      note "If the log says the Rust toolchain is too old (it needs 1.75 or newer): rustup update stable, then run this again."
    fi
  else
    note "No working Rust toolchain was found (looked on PATH, in ~/.cargo, Homebrew and ~/.rustup), so the native core was skipped and the engine runs by the old rules. To add it: https://rustup.rs, then run this again."
  fi
fi

# ---------- 2c. The embedding model the core reads ----------
# all-MiniLM-L6-v2 (Apache-2.0, 91 MB): what turns a note or something he said into a vector for memory, in place of
# the 1 GB model Ollama kept loaded. Fetched once from Hugging Face at a pinned revision, each file checked against
# its SHA-256, then tried: the core must give the known vectors for known text before the engine is pointed at it
# (kai-embed.json is what points it; without that file memory goes on using Ollama). Never fatal.
EMBED_DIR="$JHOME/models/embed"
EMBED_REV="1110a243fdf4706b3f48f1d95db1a4f5529b4d41"
EMBED_URL="https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/$EMBED_REV"
embed_ok() { [ -f "$EMBED_DIR/$1" ] && [ "$(shasum -a 256 "$EMBED_DIR/$1" | cut -d' ' -f1)" = "$2" ]; }
embed_get() {
  embed_ok "$1" "$2" && return 0
  curl -fsSL --retry 3 --connect-timeout 20 --max-time 900 -o "$EMBED_DIR/$1.part" "$EMBED_URL/$1" || { rm -f "$EMBED_DIR/$1.part"; return 1; }
  mv -f "$EMBED_DIR/$1.part" "$EMBED_DIR/$1"
  embed_ok "$1" "$2"
}
if [ -x "$JHOME/bin/kai-core" ]; then
  mkdir -p "$EMBED_DIR"
  if ! embed_ok model.safetensors 53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db; then
    bold "Fetching memory's embedding model (91 MB, once)"
  fi
  if embed_get config.json 953f9c0d463486b10a6871cc2fd59f223b2c70184f49815e7efbcab5d8908b41 \
    && embed_get tokenizer.json be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037 \
    && embed_get model.safetensors 53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db; then
    # Tried in a scratch folder first, so the running engine never sees a model that hasn't passed. (Whatever goes
    # wrong in the trial, the install carries on: hence the "|| true" under this script's "set -e".)
    EMBED_SCRATCH="$(mktemp -d)"
    for f in config.json tokenizer.json model.safetensors; do ln -s "$EMBED_DIR/$f" "$EMBED_SCRATCH/$f"; done
    printf '%s\n' '{ "id": "all-MiniLM-L6-v2", "pooling": "mean", "askPrefix": "", "notePrefix": "", "maxTokens": 256 }' > "$EMBED_SCRATCH/kai-embed.json"
    # Known text, known answer (from the reference implementation, ONNX Runtime): 384 numbers a text, the first two
    # texts 0.74568 alike, the first and third 0.04889.
    EMBED_TRY="$(printf '%s' '{"kind":"note","texts":["The cabins are cleaned between stays.","Cabin cleaning happens after each guest leaves.","Fuel is delivered to the station on Thursdays."]}' \
      | KAI_EMBED_DIR="$EMBED_SCRATCH" "$JHOME/bin/kai-core" embed 2>&1 \
      | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const r=JSON.parse(s),v=r.vectors,dot=(a,b)=>a.reduce((t,x,i)=>t+x*b[i],0);const ok=r.dims===384&&v.length===3&&Math.abs(dot(v[0],v[1])-0.74568)<1e-3&&Math.abs(dot(v[0],v[2])-0.04889)<1e-3&&Math.abs(v[0][3]-0.07186)<1e-3;console.log(ok?`ok ${r.ms} ms`:`wrong answer (${r.dims} numbers, ${dot(v[0],v[1]).toFixed(4)}, ${dot(v[0],v[2]).toFixed(4)})`)}catch(e){console.log("no answer: "+s.slice(0,200).replace(/\n/g," "))}})' 2>&1 || true)"
    case "$EMBED_TRY" in
      ok*)
        cp "$EMBED_SCRATCH/kai-embed.json" "$EMBED_DIR/kai-embed.json.new" && mv -f "$EMBED_DIR/kai-embed.json.new" "$EMBED_DIR/kai-embed.json"
        note "Memory's embedding model is in place and gives the right answers (three texts in ${EMBED_TRY#ok }). The engine moves the notes over to it when it starts; JARVIS_EMBED=ollama in jarvis.env goes back."
        ;;
      *)
        rm -f "$EMBED_DIR/kai-embed.json"
        note "The embedding model didn't pass its check ($EMBED_TRY), so memory goes on using Ollama's. Nothing else is affected."
        ;;
    esac
    rm -rf "$EMBED_SCRATCH"
  else
    note "Couldn't fetch the embedding model (no connection to huggingface.co?), so memory goes on using Ollama's for now. Run this again to retry."
  fi
fi

# ---------- 3. Home folder + templates ----------
bold "Setting up $JHOME"
JARVIS_HOME="$JHOME" "$NODE" dist/index.js setup
chmod 700 "$JHOME"
# The assistant's name (JARVIS_NAME in jarvis.env; change with: jarvis rename <Name>)
NAME="$(JARVIS_HOME="$JHOME" "$NODE" dist/index.js name 2>/dev/null | tail -1)"
case "$NAME" in ''|*[!A-Za-z]*) NAME="Kairo" ;; esac
LOWER="$(printf '%s' "$NAME" | tr '[:upper:]' '[:lower:]')"
note "Assistant name: $NAME"

# ---------- 4. Signing in to Claude: your subscription, or an API key (typed by you, hidden) ----------
if grep -Eq '^ANTHROPIC_API_KEY=.+' "$JHOME/jarvis.env" && ! grep -Eq '^JARVIS_AUTH=.+' "$JHOME/jarvis.env"; then
  note "$NAME uses your API key (billed per use). To run it on your Claude Pro/Max subscription instead: $LOWER login"
fi
if ! grep -Eq '^(ANTHROPIC_API_KEY|JARVIS_AUTH)=.+' "$JHOME/jarvis.env"; then
  echo
  echo "$NAME thinks with Claude. It can run on your Claude subscription (Pro/Max: no API key, it counts toward"
  echo "your plan's usage limits) or on an API key (billed per use)."
  read -r -p "Use your Claude subscription? [Y]es / [k]ey instead / [l]ater: " ANS || ANS="l"
  case "$ANS" in
    k|K)
      read -r -s -p "Paste the API key now (input is hidden), or press Enter to skip: " KEY || KEY=""
      echo
      if [ -n "$KEY" ]; then
        KEY="$KEY" "$NODE" -e '
          const fs=require("fs"); const f=process.argv[1]; let s=fs.readFileSync(f,"utf8");
          const set=(k,v)=>{ const re=new RegExp("^"+k+"=.*$","m"); s = re.test(s) ? s.replace(re, ()=>k+"="+v) : s.trimEnd()+"\n"+k+"="+v+"\n"; };
          set("ANTHROPIC_API_KEY", process.env.KEY); set("JARVIS_AUTH", "api-key");
          fs.writeFileSync(f, s, {mode:0o600});' "$JHOME/jarvis.env"
        note "Saved to $JHOME/jarvis.env"
      else
        note "Later: jarvis login (subscription) or jarvis login key"
      fi
      ;;
    l|L|n|N) note "Later: jarvis login (subscription) or jarvis login key" ;;
    *) JARVIS_HOME="$JHOME" "$NODE" dist/index.js login || note "Sign in later with: jarvis login" ;;
  esac
fi
chmod 600 "$JHOME/jarvis.env"

# ---------- 5. The `jarvis` command ----------
bold "Installing the jarvis command"
mkdir -p "$JHOME/bin"
cat > "$JHOME/bin/jarvis" <<EOF
#!/bin/bash
# Assistant launcher (generated by mac/install.sh). Also reachable as: $LOWER
export JARVIS_HOME="$JHOME"
if [ "\${1:-}" = "restart" ]; then
  launchctl kickstart -k "gui/$UID_/com.krishna.jarvis" && echo "Restarted." ; exit \$?
fi
if [ "\${1:-}" = "logs" ]; then exec tail -n 60 -f "$JHOME/logs/jarvis.log"; fi
if [ "\${1:-}" = "update" ]; then exec bash "$ROOT/mac/install.sh"; fi
exec "$NODE" "$ROOT/dist/index.js" "\$@"
EOF
chmod +x "$JHOME/bin/jarvis"
# link_cmd <file>: point a command name at the launcher, never replacing someone else's file
link_cmd() { if [ ! -e "$1" ] || [ "$(readlink "$1" 2>/dev/null)" = "$JHOME/bin/jarvis" ]; then ln -sfn "$JHOME/bin/jarvis" "$1" 2>/dev/null || true; fi; }
[ "$LOWER" = "jarvis" ] || link_cmd "$JHOME/bin/$LOWER"
if [ -w /usr/local/bin ]; then
  ln -sf "$JHOME/bin/jarvis" /usr/local/bin/jarvis
  [ "$LOWER" = "jarvis" ] || link_cmd "/usr/local/bin/$LOWER"
  note "Linked /usr/local/bin/jarvis and /usr/local/bin/$LOWER"
else
  if ! grep -q '\.jarvis/bin' "$HOME/.zshrc" 2>/dev/null; then
    printf '\n# Assistant (jarvis / %s commands)\nexport PATH="$HOME/.jarvis/bin:$PATH"\n' "$LOWER" >> "$HOME/.zshrc"
    note "Added ~/.jarvis/bin to PATH in ~/.zshrc (open a new Terminal tab to use \`jarvis\`)"
  fi
fi

# ---------- 5b. A private code-signing identity, so macOS permissions survive updates ----------
# macOS remembers permissions (Microphone, Accessibility, Screen Recording, Automation) per code signature.
# A throwaway ("ad-hoc") signature changes with every build, so every update would ask for all of them
# again. This makes a local signing identity once, in its own keychain (not your login keychain).
SIGN_ID="Jarvis Local Signing"
SIGN_DIR="$JHOME/signing"
SIGN_KC="$SIGN_DIR/jarvis-signing.keychain-db"
SIGNING=0
# The user's keychain search list, minus ours (one path per line).
kc_list() { security list-keychains -d user 2>/dev/null | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//' | grep -v 'jarvis-signing' || true; }
kc_set() { # kc_set <newline-separated paths>: only ever called with a list that still has the login keychain
  local IFS=$'\n'
  case "$1" in *login.keychain*) security list-keychains -d user -s $1 >/dev/null 2>&1 || true ;; esac
}
setup_signing() {
  local pw tmp before
  mkdir -p "$SIGN_DIR" && chmod 700 "$SIGN_DIR"
  if [ -f "$SIGN_KC" ] && [ -s "$SIGN_DIR/pass" ]; then
    security unlock-keychain -p "$(cat "$SIGN_DIR/pass")" "$SIGN_KC" >/dev/null 2>&1 && return 0
  fi
  before="$(kc_list)"
  case "$before" in *login.keychain*) ;; *) return 1 ;; esac
  rm -f "$SIGN_KC"
  pw="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom 2>/dev/null | head -c 32 || true)"
  [ ${#pw} -ge 16 ] || return 1
  ( umask 077; printf '%s' "$pw" > "$SIGN_DIR/pass" )
  tmp="$(mktemp -d)"
  cat > "$tmp/req.cnf" <<'CNF'
[ req ]
distinguished_name = dn
x509_extensions = ext
prompt = no
[ dn ]
CN = Jarvis Local Signing
[ ext ]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
CNF
  local ok=1
  if /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -config "$tmp/req.cnf" \
       -keyout "$tmp/key.pem" -out "$tmp/cert.pem" >/dev/null 2>&1 \
     && { /usr/bin/openssl pkcs12 -export -legacy -inkey "$tmp/key.pem" -in "$tmp/cert.pem" -name "$SIGN_ID" \
            -out "$tmp/id.p12" -passout pass:jarvis >/dev/null 2>&1 \
          || /usr/bin/openssl pkcs12 -export -inkey "$tmp/key.pem" -in "$tmp/cert.pem" -name "$SIGN_ID" \
            -out "$tmp/id.p12" -passout pass:jarvis >/dev/null 2>&1; } \
     && security create-keychain -p "$pw" "$SIGN_KC" >/dev/null 2>&1 \
     && security set-keychain-settings "$SIGN_KC" >/dev/null 2>&1 \
     && security unlock-keychain -p "$pw" "$SIGN_KC" >/dev/null 2>&1 \
     && security import "$tmp/id.p12" -k "$SIGN_KC" -P jarvis -T /usr/bin/codesign >/dev/null 2>&1 \
     && security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pw" "$SIGN_KC" >/dev/null 2>&1; then
    ok=0
  fi
  rm -rf "$tmp"
  # create-keychain may add the new keychain to the search list; keep it off (apps would ask for its password).
  kc_set "$before"
  [ "$ok" = 0 ] || rm -f "$SIGN_KC"
  return "$ok"
}
sign() { # sign <path>: with the local identity when possible, otherwise ad-hoc
  local saved rc=1
  if [ "$SIGNING" = 1 ]; then
    saved="$(kc_list)"
    case "$saved" in
      *login.keychain*)
        # codesign only looks in keychains on the search list: add ours for this one signature, then put the list back.
        kc_set "$SIGN_KC"$'\n'"$saved"
        security unlock-keychain -p "$(cat "$SIGN_DIR/pass")" "$SIGN_KC" >/dev/null 2>&1 || true
        codesign --force --keychain "$SIGN_KC" --sign "$SIGN_ID" "$1" >/dev/null 2>&1 && rc=0
        kc_set "$saved"
        ;;
    esac
  fi
  [ "$rc" = 0 ] || codesign --force --sign - "$1" >/dev/null 2>&1 || true
  return 0
}
if setup_signing; then SIGNING=1; else note "(Couldn't create a local signing identity; macOS may ask for permissions again after updates.)"; fi
srchash() { cat "$@" 2>/dev/null | shasum -a 256 | cut -c1-16; }

# ---------- 6. Calendar/Reminders helper (EventKit; handles recurring events) ----------
if command -v swiftc >/dev/null 2>&1; then
  CAL_HASH="$(srchash "$ROOT/mac/jarvis-calendar.swift" "$ROOT/mac/jarvis-calendar-Info.plist")-$SIGNING"
  if [ -x "$JHOME/bin/jarvis-calendar" ] && [ "$(cat "$JHOME/bin/.jarvis-calendar.hash" 2>/dev/null)" = "$CAL_HASH" ]; then
    note "Calendar helper is up to date."
  else
    bold "Building the Calendar helper"
    if swiftc -O -framework EventKit \
         -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$ROOT/mac/jarvis-calendar-Info.plist" \
         "$ROOT/mac/jarvis-calendar.swift" -o "$JHOME/bin/jarvis-calendar" 2>"$JHOME/logs/swift-build.log"; then
      sign "$JHOME/bin/jarvis-calendar"
      echo "$CAL_HASH" > "$JHOME/bin/.jarvis-calendar.hash"
      note "Built $JHOME/bin/jarvis-calendar (macOS will ask for Calendar access the first time it's used)"
    else
      note "Could not build it (see $JHOME/logs/swift-build.log). $NAME will use AppleScript instead."
    fi
  fi
else
  note "swiftc not found; Calendar will use AppleScript (recurring events only show their first occurrence)."
fi

# ---------- 6a. Local brain (optional): a Qwen variant with a bigger context window ----------
if command -v ollama >/dev/null 2>&1 && curl -s -m 2 -o /dev/null http://127.0.0.1:11434/api/version; then
  if ollama list 2>/dev/null | grep -q '^qwen3.5:4b'; then
    ollama create jarvis-local -f "$ROOT/mac/Modelfile.local" >/dev/null 2>&1 && note "Local brain ready: jarvis-local (switch with: jarvis brain local)"
  fi
fi

# ---------- 6a2. The voice: Kokoro, a natural neural voice that runs on this Mac ----------
# Never fatal: if anything here fails, the assistant keeps the macOS voice and the rest of the install continues.
setup_voice() {
  local TTS="$JHOME/tts" LOG="$JHOME/logs/tts-install.log" UV="" PY="" c v
  mkdir -p "$TTS"
  : > "$LOG"
  if "$TTS/venv/bin/python" -c "import kokoro_onnx, onnxruntime" >/dev/null 2>&1; then
    note "Voice engine already installed."
  else
    rm -rf "$TTS/venv"
    UV="$(command -v uv 2>/dev/null || true)"
    if [ -z "$UV" ] && command -v brew >/dev/null 2>&1; then
      note "Installing uv (a Python manager) with Homebrew…"
      HOMEBREW_NO_AUTO_UPDATE=1 brew install uv >>"$LOG" 2>&1 || true
      UV="$(command -v uv 2>/dev/null || true)"
      [ -n "$UV" ] || { [ -x "$(brew --prefix)/bin/uv" ] && UV="$(brew --prefix)/bin/uv"; }
    fi
    if [ -n "$UV" ]; then
      # uv brings its own self-contained Python, so a broken system/pyenv/conda Python can't get in the way.
      note "Creating the voice environment…"
      "$UV" venv --python 3.12 --python-preference only-managed "$TTS/venv" >>"$LOG" 2>&1 || return 1
      "$UV" pip install --python "$TTS/venv/bin/python" "kokoro-onnx>=0.5" >>"$LOG" 2>&1 || return 1
    else
      # Fallback: the first healthy Python 3.10–3.13 whose venv + pip actually work.
      for c in /opt/homebrew/bin/python3.12 /opt/homebrew/bin/python3.13 /opt/homebrew/bin/python3.11 \
               /usr/local/bin/python3.12 /usr/local/bin/python3.13 /usr/local/bin/python3.11 \
               "$(command -v python3.12 || true)" "$(command -v python3.13 || true)" "$(command -v python3 || true)"; do
        [ -n "$c" ] && [ -x "$c" ] || continue
        v="$("$c" -c 'import sys; print("%d%02d" % sys.version_info[:2])' 2>/dev/null)" || continue
        [ "$v" -ge 310 ] && [ "$v" -le 313 ] || continue
        "$c" -c "import ensurepip, pyexpat, ssl" >>"$LOG" 2>&1 || continue
        rm -rf "$TTS/venv"
        if "$c" -m venv "$TTS/venv" >>"$LOG" 2>&1 && "$TTS/venv/bin/python" -m pip install -q "kokoro-onnx>=0.5" >>"$LOG" 2>&1; then
          PY="$c"; break
        fi
      done
      [ -n "$PY" ] || return 1
    fi
  fi
  "$TTS/venv/bin/python" -c "import kokoro_onnx, onnxruntime" >>"$LOG" 2>&1 || return 1

  local BASE="https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0" f
  for f in voices-v1.0.bin kokoro-v1.0.onnx; do
    if [ ! -s "$TTS/$f" ]; then
      note "Downloading ${f}…"
      curl -fL --progress-bar -o "$TTS/$f.part" "$BASE/$f" && mv "$TTS/$f.part" "$TTS/$f" || return 1
    fi
  done
  # The half-precision model is what the voice uses by default (lighter); the full one stays as the fallback.
  if [ ! -s "$TTS/kokoro-v1.0.fp16.onnx" ]; then
    note "Downloading the lighter voice model…"
    curl -fL --progress-bar -o "$TTS/kokoro-v1.0.fp16.onnx.part" "$BASE/kokoro-v1.0.fp16.onnx" && mv "$TTS/kokoro-v1.0.fp16.onnx.part" "$TTS/kokoro-v1.0.fp16.onnx" || note "Couldn't download it; the voice keeps the full model."
  fi
  [ -s "$TTS/kokoro-v1.0.onnx" ] && [ -s "$TTS/voices-v1.0.bin" ]
}

bold "Setting up $NAME's voice"
if setup_voice; then
  note "Voice ready: Kokoro, running on this Mac. Hear it: $LOWER say hello   Other voices: $LOWER voice"
else
  note "The natural voice didn't install (details: $JHOME/logs/tts-install.log). $NAME keeps the macOS voice for now; everything else continues."
fi

# ---------- 6b. The voice app: the peacock feather that comes up when you call it ----------
# The app is named after the assistant (Kairo.app). Its bundle id never changes, so macOS permissions carry over.
APP="$HOME/Applications/$NAME.app"
APPBIN="$APP/Contents/MacOS/$NAME"
PREV_NAME="$(cat "$JHOME/.app-name" 2>/dev/null || echo Jarvis)"
VOICE_HASH="$(srchash "$ROOT"/mac/JarvisVoice/*.swift "$ROOT/mac/JarvisVoice/Info.plist" "$ROOT/mac/JarvisVoice/DotGothic16-Kai.ttf" "$ROOT/ui/icon.png")-$SIGNING-$NAME"
if [ -x "$APPBIN" ] && [ "$(cat "$APP/Contents/Resources/source.hash" 2>/dev/null)" = "$VOICE_HASH" ]; then
  bold "$NAME (the voice app) is up to date"
  mkdir -p "$HOME/Library/LaunchAgents"
  agent com.krishna.jarvis-voice "$ROOT/mac/com.krishna.jarvis-voice.plist"
elif command -v swiftc >/dev/null 2>&1; then
  bold "Building $NAME (the voice app)"
  mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
  NEWBIN="$(mktemp -d)/Jarvis"
  if swiftc -O -swift-version 5 -parse-as-library \
       -framework Cocoa -framework SwiftUI -framework Speech -framework AVFoundation -framework Carbon \
       -framework ApplicationServices -framework Network -framework ImageIO -framework CoreAudio -framework WebKit \
       "$ROOT"/mac/JarvisVoice/*.swift -o "$NEWBIN" 2>"$JHOME/logs/voice-build.log" && mv -f "$NEWBIN" "$APPBIN"; then
    cp "$ROOT/mac/JarvisVoice/Info.plist" "$APP/Contents/Info.plist"
    plutil -replace CFBundleName -string "$NAME" "$APP/Contents/Info.plist"
    plutil -replace CFBundleDisplayName -string "$NAME" "$APP/Contents/Info.plist"
    plutil -replace CFBundleExecutable -string "$NAME" "$APP/Contents/Info.plist"
    ICONSET="$(mktemp -d)/Jarvis.iconset"
    mkdir -p "$ICONSET"
    for sz in 16 32 128 256 512; do
      sips -z "$sz" "$sz" "$ROOT/ui/icon.png" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null 2>&1 || true
      sips -z "$((sz * 2))" "$((sz * 2))" "$ROOT/ui/icon.png" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null 2>&1 || true
    done
    iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/Jarvis.icns" >/dev/null 2>&1 || true
    # The board's dot-matrix face, for the strip at the top of the screen (and its licence, which travels with it).
    cp "$ROOT/mac/JarvisVoice/DotGothic16-Kai.ttf" "$ROOT/ui/DotGothic16-LICENSE.txt" "$APP/Contents/Resources/" 2>/dev/null || true
    echo "$VOICE_HASH" > "$APP/Contents/Resources/source.hash"
    sign "$APP"
    rm -f "$ROOT/mac/.last-voice-build.log"
    mkdir -p "$HOME/Library/LaunchAgents"
    agent com.krishna.jarvis-voice "$ROOT/mac/com.krishna.jarvis-voice.plist"
    if [ "$PREV_NAME" != "$NAME" ] && [ -d "$HOME/Applications/$PREV_NAME.app" ]; then
      rm -rf "$HOME/Applications/$PREV_NAME.app"
      note "Replaced $PREV_NAME.app with $NAME.app (same app underneath, so your permissions carry over)."
    fi
    echo "$NAME" > "$JHOME/.app-name"
    note "Built $APP — it starts at login."
  else
    cp "$JHOME/logs/voice-build.log" "$ROOT/mac/.last-voice-build.log" 2>/dev/null || true
    [ "$PREV_NAME" = "$NAME" ] || [ -x "$APPBIN" ] || rm -rf "$APP"
    if [ -x "$HOME/Applications/$PREV_NAME.app/Contents/MacOS/$PREV_NAME" ] || [ -x "$HOME/Applications/$PREV_NAME.app/Contents/MacOS/Jarvis" ]; then
      note "Couldn't build the new voice app (see $JHOME/logs/voice-build.log), so the previous one stays in place."
    else
      note "Could not build the voice app (see $JHOME/logs/voice-build.log). Everything else still works."
    fi
  fi
else
  note "swiftc not found, so the voice app was skipped. Install Xcode Command Line Tools (xcode-select --install) and re-run."
fi

# ---------- 7. Quick Actions: the assistant in every app's Services menu ----------
bold "Installing Quick Actions"
QA="$(mktemp -d)"
/usr/bin/python3 "$ROOT/mac/make-quick-actions.py" "$NAME" "$QA" >/dev/null
mkdir -p "$HOME/Library/Services"
for old in Jarvis "$PREV_NAME"; do
  [ "$old" = "$NAME" ] || rm -rf "$HOME/Library/Services/Ask $old.workflow" "$HOME/Library/Services/Open $old.workflow"
done
for w in "Ask $NAME" "Open $NAME"; do
  rm -rf "$HOME/Library/Services/$w.workflow"
  cp -R "$QA/$w.workflow" "$HOME/Library/Services/"
done
rm -rf "$QA"
# Keyboard shortcuts: ⌘⇧J = Ask about the selection, ⌃⌥⌘J = open the web app (best effort)
defaults write pbs NSServicesStatus -dict-add "\"(null) - Ask $NAME - runWorkflowAsService\"" \
  '{ "enabled_context_menu" = 1; "enabled_services_menu" = 1; "key_equivalent" = "@$j"; }' 2>/dev/null || true
defaults write pbs NSServicesStatus -dict-add "\"(null) - Open $NAME - runWorkflowAsService\"" \
  '{ "enabled_context_menu" = 1; "enabled_services_menu" = 1; "key_equivalent" = "@~^j"; }' 2>/dev/null || true
/System/Library/CoreServices/pbs -flush 2>/dev/null || true
note "Select text in any app → right-click → Services → Ask $NAME (or ⌘⇧J). ⌃⌥⌘J opens the web app."

# ---------- 8. Run at login + 7:00 morning brief ----------
bold "Installing background services"
mkdir -p "$HOME/Library/LaunchAgents" "$JHOME/logs"
agent com.krishna.jarvis "$ROOT/mac/com.krishna.jarvis.plist"
agent com.krishna.jarvis-brief "$ROOT/mac/com.krishna.jarvis-brief.plist"
agent com.krishna.jarvis-evening "$ROOT/mac/com.krishna.jarvis-evening.plist"
agent com.krishna.jarvis-weekly "$ROOT/mac/com.krishna.jarvis-weekly.plist"
note "The engine starts at login and stays running. Routines: morning brief 7:00, wrap-up 21:30, weekly review Sunday 18:00 (JARVIS_ROUTINES in jarvis.env turns them on or off)."

# ---------- 9. Wait for the engine, then (re)start the voice app ----------
for i in $(seq 1 15); do
  curl -s -m 1 -o /dev/null "http://localhost:$PORT/api/status" && break
  sleep 1
done
if [ -x "$APPBIN" ]; then
  launchctl kickstart -k "gui/$UID_/com.krishna.jarvis-voice" >/dev/null 2>&1 || open -a "$APP" || true
fi

# ---------- 10. A short install report (no secrets), for checking the install later ----------
sleep 3
{
  echo "date: $(date)"
  echo "signing: $SIGNING"
  echo "voice app: $( [ "$(cat "$APP/Contents/Resources/source.hash" 2>/dev/null)" = "$VOICE_HASH" ] && echo "current" || echo "NOT current (see mac/.last-voice-build.log)")"
  codesign -dv "$APP" 2>&1 | grep -E "^(Authority|Signature|Identifier)=" || true
  echo "engine: $(curl -s -m 5 "http://localhost:$PORT/api/status" || echo down)"
  echo "cargo: ${CARGO:-not found}"
  if [ -x "$JHOME/bin/kai-core" ]; then
    echo "core ($("$JHOME/bin/kai-core" --version 2>&1)):"
    "$JHOME/bin/kai-core" once 2>&1 | head -16 | sed 's/^/  /'
  else
    echo "core: not built$( [ -s "$JHOME/logs/core-build.log" ] && echo " (last lines of the build log follow)" )"
    tail -8 "$JHOME/logs/core-build.log" 2>/dev/null | sed 's/^/  /'
  fi
  echo "memory: $(cat "$JHOME/jarvis.memory.jsonl.meta.json" 2>/dev/null | head -c 600 || echo "no record yet of which model embedded the notes")"
  grep -E "core: ready|memory .*(moved from|staying with|couldn't move)" "$JHOME/logs/jarvis.log" 2>/dev/null | tail -4 | sed 's/^/  /'
} > "$ROOT/.install-report" 2>/dev/null || true

bold "Done."
cat <<EOF
  Talk to it:     say "$NAME, …" or press ⌥Space and speak. It works quietly and answers in a sentence.
                  While it works: "$NAME, stop" or ⌥Space cancels.
                  A pill at the top of the screen shows it listening, working and talking.
  First run:      macOS may ask you to allow $NAME a few things; allow all of them:
                    Microphone and Speech Recognition (click Allow),
                    Accessibility and Screen & System Audio Recording (turn on "$NAME" in the list
                    that opens; if it offers "Quit & Reopen", click it).
                  The first time $NAME controls an app (Music, Safari, Messages…), click OK once.
                  Anything $NAME still asks about, answer "yes", "no" or "always".
  Board:          push the mouse against the right edge of the screen, or http://localhost:4141/board
  Menu bar:       the icon: talk, listening mode, keep the pill on screen, the dashboard, new topic…
  Update:         $LOWER update (after editing ~/Developer/jarvis, or to rebuild everything)
  If you'd rather type: http://localhost:$PORT   ·   Terminal: $LOWER "what's due this week"
  Devices:        $JHOME/devices.json (a simulated robot arm to start: http://localhost:$PORT/arm) · $LOWER devices
  Settings:       $JHOME/jarvis.env   (Canvas token, Telegram, model)   then: jarvis restart
  New name:       jarvis rename <Name>
  Persona:        $JHOME/JARVIS.md · who you are: $JHOME/ME.md · open work: $JHOME/WORK.md
  Your world:     "$NAME, good morning" · "focus on Kanha" · "what's on my plate?" · "wrap up"
                  "I applied to Stripe" · "log chest and triceps" · "practice Marathi" · "interview prep"
                  "have Claude Code fix the promos bug in Kanha" · "deploy the Merrill site" (asks first)
  Background:     "$NAME, in the background, …": it works while you do and tells you when it's done · $LOWER tasks
  Sign-in:        $LOWER login (your Claude subscription) · $LOWER login status
EOF
