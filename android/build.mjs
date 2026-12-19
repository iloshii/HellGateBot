// 构建安卓 APK（不依赖 Gradle；Windows/macOS 通用）
// 依赖：JDK 17、Android SDK（build-tools + platform）。路径可用环境变量覆盖。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
process.chdir(here);

const JDK = process.env.DYBOT_JDK || "D:/jiaoben/.android/jdk17.0.21_1";
const SDK = process.env.DYBOT_SDK || "D:/jiaoben/.android/sdk";
const BT = path.join(SDK, "build-tools/34.0.0");
const AJAR = path.join(SDK, "platforms/android-34/android.jar");
const env = Object.assign({}, process.env, { JAVA_HOME: JDK });

const run = (cmd, args, opts = {}) => {
  process.stdout.write("> " + path.basename(cmd) + " " + args.slice(0, 3).join(" ") + "\n");
  // Windows 下 .bat 不能直接 spawn，走 cmd /c
  if (process.platform === "win32" && /\.bat$/i.test(cmd)) {
    return execFileSync(process.env.ComSpec || "cmd.exe", ["/c", cmd, ...args], {
      stdio: ["ignore", "inherit", "inherit"], env, ...opts
    });
  }
  return execFileSync(cmd, args, { stdio: ["ignore", "inherit", "inherit"], env, ...opts });
};

const sys = (n) => (process.platform === "win32" ? n + ".exe" : n);
const bat = (n) => (process.platform === "win32" ? n + ".bat" : n);
const packageInfo = JSON.parse(fs.readFileSync("../package.json", "utf8"));
const [versionMajor, versionMinor, versionPatch] = packageInfo.version.split(".").map(Number);
const versionCode = versionMajor * 10000 + versionMinor * 100 + versionPatch;

fs.mkdirSync("assets/bot", { recursive: true });
fs.mkdirSync("dist", { recursive: true });
fs.rmSync("build", { recursive: true, force: true });
fs.mkdirSync("build", { recursive: true });

// 1) 同步共享前端与机器人代码
for (const [src, dst] of [
  ["../dashboard.html", "assets/dashboard.html"],
  ["../bot/parse.js", "assets/bot/parse.js"],
  ["../bot/core.js", "assets/bot/core.js"],
  ["../bot/dungeons.js", "assets/bot/dungeons.js"],
  ["../rules.default.json", "assets/rules.default.json"]
]) {
  fs.copyFileSync(src, dst);
}

// 2) 资源
run(path.join(BT, sys("aapt2")), ["compile", "--dir", "res", "-o", "build/res.zip"]);

// 3) 资源 + assets 链接
run(path.join(BT, sys("aapt2")), [
  "link", "-o", "build/app-unsigned.apk",
  "-I", AJAR, "--manifest", "AndroidManifest.xml",
  "-A", "assets",
  "--min-sdk-version", "24", "--target-sdk-version", "34",
  "--version-code", String(versionCode), "--version-name", packageInfo.version,
  "build/res.zip"
]);

// 4) javac
fs.mkdirSync("build/classes", { recursive: true });
const sources = fs.readdirSync("java/local/dybot").filter((f) => f.endsWith(".java")).map((f) => "java/local/dybot/" + f);
run(path.join(JDK, "bin", sys("javac")), [
  "-encoding", "UTF-8", "-source", "8", "-target", "8", "-nowarn",
  "-bootclasspath", AJAR, "-d", "build/classes", ...sources
]);

// 5) d8 → classes.dex
fs.mkdirSync("build/dex", { recursive: true });
const classes = [];
(function walk(dir) {
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (n.endsWith(".class")) classes.push(p);
  }
})("build/classes");
run(path.join(BT, bat("d8")), ["--lib", AJAR, "--min-api", "24", "--output", "build/dex", ...classes]);

// 6) classes.dex 塞进 APK（用 python 的 zipfile，追加到根目录）
run(process.platform === "win32" ? "python" : "python3", ["-c", `
import zipfile, shutil
shutil.copyfile("build/app-unsigned.apk", "build/app-with-dex.apk")
with zipfile.ZipFile("build/app-with-dex.apk", "a", zipfile.ZIP_DEFLATED) as z:
    z.write("build/dex/classes.dex", "classes.dex")
`]);

// 7) 对齐 + 签名。CI 必须使用固定的发布密钥。
run(path.join(BT, sys("zipalign")), ["-f", "4", "build/app-with-dex.apk", "build/app-aligned.apk"]);
let keystorePath;
let keystorePassword;
let keyAlias;
if (process.env.DYBOT_KEYSTORE_BASE64 && process.env.DYBOT_KEYSTORE_PASSWORD) {
  keystorePath = path.join("build", "release.keystore");
  fs.writeFileSync(keystorePath, Buffer.from(process.env.DYBOT_KEYSTORE_BASE64, "base64"), { mode: 0o600 });
  keystorePassword = process.env.DYBOT_KEYSTORE_PASSWORD;
  keyAlias = "dybot-release";
} else if (process.env.GITHUB_ACTIONS === "true") {
  throw new Error("Android release signing secrets are required");
} else {
  keystorePath = "debug.keystore";
  keystorePassword = "android";
  keyAlias = "androiddebugkey";
  if (!fs.existsSync(keystorePath)) {
    run(path.join(JDK, "bin", sys("keytool")), [
      "-genkeypair", "-keystore", keystorePath, "-storepass", keystorePassword,
      "-alias", keyAlias, "-keypass", keystorePassword, "-keyalg", "RSA",
      "-keysize", "2048", "-validity", "10000",
      "-dname", "CN=DyBot, OU=local, O=local, L=local, ST=local, C=CN"
    ]);
  }
}
run(path.join(BT, bat("apksigner")), [
  "sign", "--ks", keystorePath, "--ks-pass", "pass:" + keystorePassword,
  "--ks-key-alias", keyAlias, "--key-pass", "pass:" + keystorePassword,
  "--out", "dist/HellGateBot-android.apk", "build/app-aligned.apk"
]);

const size = fs.statSync("dist/HellGateBot-android.apk").size;
console.log("\nAPK: android/dist/HellGateBot-android.apk  " + (size / 1024).toFixed(0) + " KB");
