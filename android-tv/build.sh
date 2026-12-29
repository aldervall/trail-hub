#!/usr/bin/env bash
# Build the Trail Live TV APK with the plain Android SDK tools (no Gradle).
#
#   ./build.sh                                    -> dist/trail-tv.apk
#   TV_URL=https://trail.aldervall.se/tv ./build.sh
#   TV_TOKEN=trl_... ./build.sh                   -> bake a personal auto-login token into the TV URL
#   VERSION_CODE=4 VERSION_NAME=1.3 ./build.sh    -> bump version for an update
#   PUBLISH=1 ./build.sh                          -> also copy to ../public/download/trail-tv.apk (refused with a token)
#   REQUIRE_KEYSTORE=1 ./build.sh                 -> fail instead of creating a new signing key (CI)
#
# First run downloads JDK 17 + Android command-line tools (~750 MB) into
# $TRAIL_ANDROID_TOOLS (default ~/.cache/smallhours-android, shared across repos).
set -euo pipefail
cd "$(dirname "$0")"

TOOLS=${TRAIL_ANDROID_TOOLS:-$HOME/.cache/smallhours-android}
BASE_TV_URL=${TV_URL:-https://trail.aldervall.se/tv}
if [ -n "${TV_TOKEN:-}" ]; then
  if [[ "$BASE_TV_URL" == *"#"* ]]; then
    FULL_TV_URL="${BASE_TV_URL}&token=${TV_TOKEN}"
  else
    FULL_TV_URL="${BASE_TV_URL}#token=${TV_TOKEN}"
  fi
else
  FULL_TV_URL="$BASE_TV_URL"
fi
# The URL is readable in the APK, so a public download must never carry a token.
if [ "${PUBLISH:-0}" = "1" ] && [[ "$FULL_TV_URL" == *"token="* ]]; then
  echo "PUBLISH=1 makes the APK public, but the TV URL contains a personal token; refusing to build. Unset TV_TOKEN (and remove any token from TV_URL)." >&2
  exit 1
fi
VERSION_CODE=${VERSION_CODE:-3}
VERSION_NAME=${VERSION_NAME:-1.2}
BUILD_TOOLS_VERSION=34.0.0
PLATFORM_VERSION=android-34

# --- Toolchain (downloaded once) ---
mkdir -p "$TOOLS"
if [ ! -x "$TOOLS/jdk/bin/java" ]; then
  echo "Downloading JDK 17..."
  curl -fsSL -o "$TOOLS/jdk.tgz" "https://api.adoptium.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/eclipse"
  mkdir -p "$TOOLS/jdk" && tar -xzf "$TOOLS/jdk.tgz" -C "$TOOLS/jdk" --strip-components=1 && rm "$TOOLS/jdk.tgz"
fi
export JAVA_HOME="$TOOLS/jdk" PATH="$TOOLS/jdk/bin:$PATH"

SDKMANAGER="$TOOLS/sdk/cmdline-tools/latest/bin/sdkmanager"
if [ ! -x "$SDKMANAGER" ]; then
  echo "Downloading Android command-line tools..."
  curl -fsSL -o "$TOOLS/cmdline-tools.zip" https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
  mkdir -p "$TOOLS/sdk/cmdline-tools"
  unzip -q "$TOOLS/cmdline-tools.zip" -d "$TOOLS/sdk/cmdline-tools"
  mv "$TOOLS/sdk/cmdline-tools/cmdline-tools" "$TOOLS/sdk/cmdline-tools/latest"
  rm "$TOOLS/cmdline-tools.zip"
fi
BT="$TOOLS/sdk/build-tools/$BUILD_TOOLS_VERSION"
ANDROID_JAR="$TOOLS/sdk/platforms/$PLATFORM_VERSION/android.jar"
if [ ! -x "$BT/aapt2" ] || [ ! -f "$ANDROID_JAR" ]; then
  echo "Installing Android platform + build tools..."
  yes | "$SDKMANAGER" --sdk_root="$TOOLS/sdk" --licenses >/dev/null || true
  "$SDKMANAGER" --sdk_root="$TOOLS/sdk" "platforms;$PLATFORM_VERSION" "build-tools;$BUILD_TOOLS_VERSION" >/dev/null
fi

# --- Build ---
rm -rf build && mkdir -p build/res build/gen build/classes build/art dist
cp -R res/. build/res/
python3 - "$FULL_TV_URL" <<'EOF'
import sys
from xml.sax.saxutils import escape
url = escape(sys.argv[1])
with open("build/res/values/config.xml", "w", encoding="utf-8") as f:
    f.write('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n')
    f.write(f'    <string name="tv_url" translatable="false">{url}</string>\n')
    f.write('</resources>\n')
EOF

echo "Generating Trail Live TV icons + banner..."
javac -d build/art tools/GenArt.java
java -Djava.awt.headless=true -cp build/art GenArt build/res

echo "Linking resources..."
"$BT/aapt2" compile --dir build/res -o build/res.zip
"$BT/aapt2" link -o build/app.unsigned.apk -I "$ANDROID_JAR" \
  --manifest AndroidManifest.xml --java build/gen \
  --min-sdk-version 21 --target-sdk-version 34 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" \
  build/res.zip

echo "Compiling..."
javac -Xlint:all -Xlint:-options -Werror --release 8 -classpath "$ANDROID_JAR" -d build/classes \
  $(find src build/gen -name '*.java')
"$BT/d8" --release --min-api 21 --lib "$ANDROID_JAR" --output build $(find build/classes -name '*.class')

python3 - <<'EOF'
import zipfile
with zipfile.ZipFile('build/app.unsigned.apk', 'a', zipfile.ZIP_DEFLATED) as apk:
    apk.write('build/classes.dex', 'classes.dex')
EOF
"$BT/zipalign" -p -f 4 build/app.unsigned.apk build/app.aligned.apk

# --- Sign (key is created once; keep keystore/ safe — updates must use the same key) ---
mkdir -p keystore
if [ ! -f keystore/trail-tv.jks ] && [ "${REQUIRE_KEYSTORE:-0}" = "1" ]; then
  echo "android-tv/keystore/trail-tv.jks is missing and REQUIRE_KEYSTORE=1; refusing to create a new key." >&2
  exit 1
fi
if [ ! -f keystore/trail-tv.jks ]; then
  echo "Creating signing key in android-tv/keystore/ (back it up!)..."
  head -c 24 /dev/urandom | base64 | tr -d '/+=' > keystore/password
  chmod 600 keystore/password
  keytool -genkeypair -keystore keystore/trail-tv.jks -alias trailtv -keyalg RSA -keysize 2048 \
    -validity 10000 -storepass:file keystore/password -keypass:file keystore/password \
    -dname "CN=Trail Live TV, O=Aldervall" >/dev/null
fi
"$BT/apksigner" sign --ks keystore/trail-tv.jks --ks-key-alias trailtv \
  --ks-pass file:keystore/password \
  --out dist/trail-tv.apk build/app.aligned.apk
"$BT/apksigner" verify dist/trail-tv.apk
rm -f dist/trail-tv.apk.idsig

if [ "${PUBLISH:-0}" = "1" ]; then
  mkdir -p ../public/download
  cp dist/trail-tv.apk ../public/download/trail-tv.apk
  echo "Published to public/download/trail-tv.apk"
fi

echo "Built dist/trail-tv.apk ($(du -h dist/trail-tv.apk | cut -f1)) -> $BASE_TV_URL"
