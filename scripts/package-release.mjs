#!/usr/bin/env node
// Build a release zip of this skill:
//
//   node scripts/package-release.mjs [out-dir]                       → wechat-mp-v<version>.zip
//   node scripts/package-release.mjs [out-dir] --with-node win-x64   → wechat-mp-v<version>-with-node-win-x64.zip
//
// --with-node adds a portable Node in runtime/ (node.exe and Node's LICENSE, as published), so the
// package runs on a Windows computer without Node installed: wxmp.cmd uses runtime\node.exe first.
// The Node archive is checked against the SHASUMS256.txt of its release before anything is taken out.
//   --node-version <x.y.z>   which Node to bundle; default: the newest LTS release, as index.json lists
//                            them, of the major line of the Node running this script (the line the tests
//                            were run with), so it carries that line's latest security fixes
//   --node-mirror <url>      where the Node releases are; default https://nodejs.org/dist (in China, for
//                            example https://npmmirror.com/mirrors/node). SHASUMS256.txt comes from there too.
//
// Only files meant for publication are included; it refuses to package anything that looks like
// personal data (databases, article folders, lock files) and checks the shipped text for leaks.
import { readdirSync, statSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, cpSync, copyFileSync, existsSync } from "node:fs";
import { join, dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { tmpdir, homedir, userInfo } from "node:os";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: { "with-node": { type: "string" }, "node-version": { type: "string" }, "node-mirror": { type: "string" } },
});
if (positionals.length > 1) throw new Error(`one output folder at most, got: ${positionals.join(" ")}`);
const outDir = resolve(positionals[0] || join(ROOT, "..", "wechat-mp-release"));
// Windows only: the launcher that looks for runtime\node.exe is wxmp.cmd (and wxmp under Git Bash).
const NODE_TARGETS = ["win-x64", "win-arm64"];
const target = opt["with-node"];
if (target !== undefined && !NODE_TARGETS.includes(target)) throw new Error(`--with-node takes ${NODE_TARGETS.join(" or ")}, not "${target}"`);
if (!target && (opt["node-version"] || opt["node-mirror"])) throw new Error("--node-version and --node-mirror go with --with-node");
const nodeMirror = (opt["node-mirror"] ?? "https://nodejs.org/dist").replace(/\/+$/, "");
const checkNodeVersion = (v) => {
  if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`--node-version wants a version such as 24.11.1, not "${v}"`);
  const [maj, min] = v.split(".").map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) throw new Error(`Node ${v} is too old for wxmp, which needs 22.13 or newer`);
  return v;
};
if (target) {
  if (opt["node-version"]) checkNodeVersion(opt["node-version"].replace(/^v/, ""));
  if (!/^https?:\/\//.test(nodeMirror)) throw new Error(`--node-mirror wants an http(s) address, not "${nodeMirror}"`);
}
const name = `wechat-mp-v${version}${target ? `-with-node-${target}` : ""}`;
const folder = "wechat-mp"; // the folder inside the zip: the skill name the docs tell people to copy

const INCLUDE = ["SKILL.md", "README.md", "CHANGELOG.md", "LICENSE", "package.json", ".gitignore", ".gitattributes", "wxmp", "wxmp.cmd", "scripts", "tests"];
const FORBIDDEN = /(^|\/)(node_modules|articles|raw|exports|test-fixtures-local)(\/|$)|\.db(-wal|-shm)?$|wxmp\.lock$/i;

const files = [];
const walk = (p) => {
  const st = statSync(p);
  if (st.isDirectory()) for (const e of readdirSync(p)) walk(join(p, e));
  else files.push(relative(ROOT, p).split(sep).join("/"));
};
for (const f of INCLUDE) if (existsSync(join(ROOT, f))) walk(join(ROOT, f));
const bad = files.filter((f) => FORBIDDEN.test(f));
if (bad.length) throw new Error(`refusing to package: ${bad.join(", ")}`);

// Text checks: no paths or names of the machine that builds the package (read at run time, so this
// file itself holds nothing personal), no Windows user paths, and no account IDs other than the
// fictional test ones. The bundled Node is not text: it is checked against its published checksum.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
let user = "";
try {
  user = userInfo().username;
} catch {
  /* no user entry: skip that check */
}
// On Windows the temp folder usually lies in the user's folder and often spells that folder in its
// 8.3 short form (six characters, a tilde and a digit): that path counts, and so does the short name.
const home = homedir();
const temp = /^[a-z]:[\\/]+users[\\/]+[^\\/]+/i.test(tmpdir()) ? tmpdir() : "";
const shortNames = temp.split(/[\\/]+/).filter((s) => /~\d/.test(s));
const local = [home, temp, dirname(ROOT), user, ...shortNames].filter((s) => s && s.length > 2).flatMap((s) => [s, s.replace(/\\/g, "/")]);
const leakParts = [...new Set(local)].map(escapeRe);
leakParts.push("C:[\\\\/]+Users[\\\\/]+[A-Za-z]+", "MP_WXS_(\\d{7,})");
const LEAK = new RegExp(leakParts.join("|"), "gi");
// Every shipped file is checked, whatever its type (read as UTF-8 and as UTF-16), and so is its name.
const leaks = [];
for (const f of files) {
  const bytes = readFileSync(join(ROOT, f));
  for (const [where, text] of [
    [`${f} (file name)`, f],
    [f, bytes.toString("utf8")],
    [`${f} (UTF-16)`, bytes.toString("utf16le")],
  ]) {
    for (const m of text.matchAll(LEAK)) {
      if (m[1] && /^(1234567890|9876543210)$/.test(m[1])) continue;
      leaks.push(`${where}: ${m[0]}`);
    }
  }
}
if (leaks.length) throw new Error(`possible personal data in shipped files:\n  ${leaks.join("\n  ")}`);

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function download(url) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(600_000) });
  } catch (e) {
    throw new Error(`cannot download ${url}: ${e.cause?.message ?? e.message}`);
  }
  if (!res.ok) throw new Error(`cannot download ${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Take the named members out of a zip: Windows' own tar (bsdtar) reads zips; elsewhere unzip, or tar. */
function unzipMembers(zip, dir, members) {
  const tries =
    process.platform === "win32"
      ? [[join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-xf", zip, "-C", dir, ...members]]]
      : [
          ["unzip", ["-q", "-o", zip, ...members, "-d", dir]],
          ["tar", ["-xf", zip, "-C", dir, ...members]],
        ];
  for (const [cmd, args] of tries) {
    const r = spawnSync(cmd, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    if (r.status === 0 && members.every((m) => existsSync(join(dir, m)))) return;
  }
  throw new Error(`cannot unpack ${zip}: needs tar (Windows 10 or later has it) or unzip`);
}

/** --node-version, or the newest LTS release of the running Node's major line that has a zip for the target. */
async function pickNodeVersion() {
  if (opt["node-version"]) return checkNodeVersion(opt["node-version"].replace(/^v/, ""));
  const major = process.versions.node.split(".")[0];
  const index = JSON.parse((await download(`${nodeMirror}/index.json`)).toString("utf8"));
  const newer = (a, b) => {
    const [x, y] = [a, b].map((v) => v.split(".").map(Number));
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  };
  const best = index
    .filter((r) => r.lts && typeof r.version === "string" && r.version.startsWith(`v${major}.`) && r.files?.includes(`${target}-zip`))
    .map((r) => r.version.slice(1))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
    .sort(newer)
    .at(-1);
  if (!best) throw new Error(`${nodeMirror}/index.json lists no LTS release of Node ${major} for ${target}: name one with --node-version`);
  return checkNodeVersion(best);
}

/** Download Node for the target, check it, and put node.exe, Node's LICENSE and a note into dest. */
async function bundleNode(dest) {
  const nodeVersion = await pickNodeVersion();
  const base = `${nodeMirror}/v${nodeVersion}`;
  const top = `node-v${nodeVersion}-${target}`;
  const archive = `${top}.zip`;
  console.log(`Node v${nodeVersion} (${target}) from ${base}/`);
  const sums = (await download(`${base}/SHASUMS256.txt`)).toString("utf8");
  const listed = sums
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/))
    .find(([, file]) => file === archive)?.[0];
  if (!listed || !/^[0-9a-f]{64}$/i.test(listed)) throw new Error(`${base}/SHASUMS256.txt does not list ${archive}`);
  const zip = await download(`${base}/${archive}`);
  const got = sha256(zip);
  if (got !== listed.toLowerCase()) throw new Error(`checksum mismatch for ${archive}: SHASUMS256.txt says ${listed}, the download is ${got}`);
  const work = mkdtempSync(join(tmpdir(), "wxmp-node-"));
  try {
    writeFileSync(join(work, archive), zip);
    unzipMembers(join(work, archive), work, [`${top}/node.exe`, `${top}/LICENSE`]);
    mkdirSync(dest, { recursive: true });
    copyFileSync(join(work, top, "node.exe"), join(dest, "node.exe"));
    copyFileSync(join(work, top, "LICENSE"), join(dest, "LICENSE"));
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  const exeHash = sha256(readFileSync(join(dest, "node.exe")));
  writeFileSync(
    join(dest, "README.md"),
    `# 随附的 Node.js

这个文件夹里是 Node.js 的 Windows 版官方程序。wxmp 的启动脚本 \`wxmp.cmd\` 优先用这里的 \`node.exe\`，所以这台电脑不用另装 Node。

| 项目 | 内容 |
|---|---|
| 版本 | v${nodeVersion}（${target}） |
| 来源 | ${base}/${archive} |
| 压缩包 sha256 | \`${got}\`（与同一版本的 SHASUMS256.txt 一致） |
| node.exe sha256 | \`${exeHash}\` |
| 许可证 | 同目录的 \`LICENSE\`：Node.js 及其组件的许可证 |

\`node.exe\` 和 \`LICENSE\` 原样取自上面的压缩包，没有改动。

不想用随附的 Node（比如已经装了 Node）时，删掉整个 \`runtime\` 文件夹即可，wxmp 会改用系统里的 \`node\`。
`,
  );
  return { version: nodeVersion, archive, archiveHash: got, exeHash };
}

const stage = join(tmpdir(), `${name}-${process.pid}`);
rmSync(stage, { recursive: true, force: true });
let node;
try {
  for (const f of files) {
    mkdirSync(dirname(join(stage, folder, f)), { recursive: true });
    cpSync(join(ROOT, f), join(stage, folder, f));
  }
  if (target) node = await bundleNode(join(stage, folder, "runtime"));
  mkdirSync(outDir, { recursive: true });
  const zip = join(outDir, `${name}.zip`);
  rmSync(zip, { force: true });
  const r =
    process.platform === "win32"
      ? spawnSync("powershell", ["-NoProfile", "-Command", "Compress-Archive -LiteralPath $env:WXMP_STAGE -DestinationPath $env:WXMP_ZIP"], {
          stdio: "inherit",
          env: { ...process.env, WXMP_STAGE: join(stage, folder), WXMP_ZIP: zip },
        })
      : spawnSync("zip", ["-qr", zip, folder], { cwd: stage, stdio: "inherit" });
  if (r.status !== 0) throw new Error("zip failed");
  console.log(`${files.length} files${node ? ` + Node v${node.version} ${target} (node.exe sha256 ${node.exeHash})` : ""} → ${zip}`);
  console.log(`sha256 ${sha256(readFileSync(zip))}`);
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
