#!/usr/bin/env bash
# 构建安卓 debug APK（无需 Gradle/Android Studio）
set -e
cd "$(dirname "$0")"

ROOT=".."
JDK="D:/jiaoben/.android/jdk17.0.21_1"
SDK="D:/jiaoben/.android/sdk"
BT="$SDK/build-tools/34.0.0"
AJAR="$SDK/platforms/android-34/android.jar"

export JAVA_HOME="$JDK"
export PATH="$JDK/bin:$PATH:"

# 1) 同步共享 JS/HTML 到 assets
mkdir -p assets/bot build dist
cp "$ROOT/dashboard.html" assets/dashboard.html
cp "$ROOT/bot/parse.js" assets/bot/parse.js
cp "$ROOT/bot/core.js" assets/bot/core.js
cp "$ROOT/bot/dungeons.js" assets/bot/dungeons.js
cp "$ROOT/rules.default.json" assets/rules.default.json

# 2) 资源
rm -rf build/res.zip
"$BT/aapt2.exe" compile --dir res -o build/res.zip

# 3) 打包资源 + assets
rm -f build/app-unsigned.apk
"$BT/aapt2.exe" link -o build/app-unsigned.apk \
  -I "$AJAR" --manifest AndroidManifest.xml \
  -A assets --min-sdk-version 24 --target-sdk-version 34 \
  --version-code 1 --version-name 1.0.0 \
  build/res.zip

# 4) 编译 Java
rm -rf build/classes build/dex
mkdir -p build/classes build/dex
"$JDK/bin/javac.exe" -encoding UTF-8 -source 8 -target 8 -nowarn \
  -bootclasspath "$AJAR" -d build/classes \
  java/local/dybot/*.java

# 5) dex
"$BT/d8.bat" --lib "$AJAR" --min-api 24 --output build/dex \
  $(find build/classes -name '*.class')

# 6) 塞进 APK
python - <<'PYZIP'
import zipfile, shutil
shutil.copyfile("build/app-unsigned.apk", "build/app-with-dex.apk")
with zipfile.ZipFile("build/app-with-dex.apk", "a", zipfile.ZIP_DEFLATED) as z:
    z.write("build/dex/classes.dex", "classes.dex")
PYZIP
mv -f build/app-with-dex.apk build/app-unsigned.apk

# 7) 对齐 + 签名
"$BT/zipalign.exe" -f 4 build/app-unsigned.apk build/app-aligned.apk
if [ ! -f debug.keystore ]; then
  "$JDK/bin/keytool.exe" -genkeypair -keystore debug.keystore -storepass android \
    -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 \
    -validity 10000 -dname "CN=DyBot, OU=local, O=local, L=local, ST=local, C=CN" >/dev/null 2>&1
fi
"$BT/apksigner.bat" sign --ks debug.keystore --ks-pass pass:android \
  --key-pass pass:android --out dist/HellGateBot-android.apk build/app-aligned.apk

ls -lh dist/HellGateBot-android.apk
