#!/bin/sh
# Puts AnySync on this Raspberry Pi, for the person running it. No password needed,
# unless Node or ffmpeg is missing. Run it again to update; running it changes no shoots.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
home="$HOME/.local/share/anysync/app"
bin="$HOME/.local/bin"

missing=""
command -v node >/dev/null 2>&1 || missing="$missing nodejs"
{ command -v ffmpeg && command -v ffprobe; } >/dev/null 2>&1 || missing="$missing ffmpeg"
if [ -n "$missing" ]; then
  echo "AnySync needs these first:$missing"
  echo "Put them on with:  sudo apt install$missing"
  exit 1
fi
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 18 || (a === 18 && b >= 15) ? 0 : 1)' || {
  echo "AnySync needs Node 18.15 or newer. This Pi has $(node --version)."
  exit 1
}

# the new copy is made beside the old one and swapped in, so a power cut never leaves half of it
mkdir -p "$(dirname "$home")" "$bin"
rm -rf "$home.new"
cp -R "$here" "$home.new"
rm -rf "$home.old"
if [ -d "$home" ]; then mv "$home" "$home.old"; fi
mv "$home.new" "$home"
rm -rf "$home.old"

cat > "$bin/anysync" <<EOF
#!/bin/sh
exec node "$home/src/cli.js" "\$@"
EOF
chmod +x "$bin/anysync"
# tell the other GORILLAGEAR Studio apps on this Pi where it is
node - "$home" "$bin/anysync" <<'EOF'
const fs = require('fs'), path = require('path'), os = require('os');
const [app, launch] = process.argv.slice(2);
const dir = process.env.GORILLAGEAR_STUDIO_DIR || path.join(os.homedir(), '.local/share/gorillagear/studio');
const file = path.join(dir, 'apps', 'anysync.json');
let before = {};
try { before = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* first time */ }
const manifest = JSON.parse(fs.readFileSync(path.join(app, 'suite-app.json'), 'utf8'));
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file + '.new', JSON.stringify({ ...manifest, installed_at: before.installed_at || new Date().toISOString(), launch: [launch] }, null, 2));
fs.renameSync(file + '.new', file);
EOF
echo "AnySync is ready. Try it on a copy of a shoot:"
echo "  $bin/anysync --sync \"/path/to/shoot\" --again --time"
