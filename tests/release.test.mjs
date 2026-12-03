// The portable Node of the -with-node-win-x64 release package: wxmp.cmd runs runtime\node.exe before any node on
// the PATH, and package-release.mjs bundles a Node it has checked against the release's SHASUMS256.txt.
// Windows only, like the package. Nothing here goes on the network: the Node "release" is a local stand-in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync } from "node:fs";
import { join, delimiter } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import { sandbox, ROOT } from "./helpers.mjs";

const WIN = process.platform === "win32";
const SKIP = !WIN && "the portable Node ships for Windows only";
const SHIPPED = ["SKILL.md", "README.md", "CHANGELOG.md", "LICENSE", "package.json", "wxmp", "wxmp.cmd", "scripts", "tests"];
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const TAR = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const rmrf = (p) => rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

const collect = (child) =>
  new Promise((res) => {
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => res({ code, out }));
  });

/** Run wxmp.cmd the way a terminal does: through cmd.exe, with the arguments as one command line. */
const runCmd = (cmdFile, args, env, cwd) =>
  collect(spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `""${cmdFile}" ${args}"`], { env, cwd, windowsVerbatimArguments: true, windowsHide: true }));

/** The same environment with every folder that holds a node.exe taken off the PATH. */
function withoutNode(env) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const path = (env[key] ?? "")
    .split(delimiter)
    .filter((d) => d && !existsSync(join(d, "node.exe")))
    .join(delimiter);
  return { ...env, [key]: path };
}

test("wxmp.cmd runs runtime\\node.exe first, passes arguments and exit codes through, and falls back to the PATH", { skip: SKIP }, async () => {
  const S = sandbox();
  const base = mkdtempSync(join(tmpdir(), "wxmp 便携 测试-"));
  try {
    const skill = join(base, "我的 skills (副本)", "wechat-mp");
    for (const f of SHIPPED) cpSync(join(ROOT, f), join(skill, f), { recursive: true });
    mkdirSync(join(skill, "runtime"));
    copyFileSync(process.execPath, join(skill, "runtime", "node.exe"));
    const cmd = join(skill, "wxmp.cmd");
    const noNode = withoutNode(S.env);
    assert.equal(spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", "where node"], { env: noNode, windowsHide: true }).status, 1, "the PATH of the test has no node");

    const v = await runCmd(cmd, "version", noNode, base);
    assert.equal(v.code, 0, v.out);
    assert.equal(v.out.trim(), `wxmp ${VERSION}`);
    const d = await runCmd(cmd, "doctor", noNode, base);
    assert.match(d.out, /\[ OK \] Node\.js\s+v[\d.]+（需要 ≥ 22\.13）  随附的便携版（runtime\\node\.exe）/, d.out);

    // spaces, parentheses, a caret and Chinese in an argument reach wxmp unchanged
    const add = await runCmd(cmd, 'watch add MP_WXS_1234567890 --name "示例 (副本) a^b"', noNode, base);
    assert.equal(add.code, 0, add.out);
    // and unquoted parentheses, as PowerShell passes `--name 'a(b)c'` on to cmd.exe
    const paren = await runCmd(cmd, "watch add MP_WXS_9876543210 --name a(b)c", noNode, base);
    assert.equal(paren.code, 0, paren.out);
    const ls = await runCmd(cmd, "watch ls", noNode, base);
    assert.match(ls.out, /示例 \(副本\) a\^b/, ls.out);
    assert.match(ls.out, /a\(b\)c/, ls.out);
    // exit codes pass through: 1 for a usage error, 2 when WeRead cannot be reached
    assert.equal((await runCmd(cmd, "nosuchcommand", noNode, base)).code, 1);
    const offline = await runCmd(cmd, "search account 示例 --refresh", { ...noNode, WXMP_WEREAD_CLI: "" }, base);
    assert.equal(offline.code, 2, offline.out);
    // a link cut at its first & (PowerShell → cmd.exe): the hint names the Node that is there
    const cut = await runCmd(cmd, '"fetch" "https://mp.weixin.qq.com/s?__biz=MTIzNDU2Nzg5MA=="', noNode, base);
    assert.match(cut.out, /链接不完整/, cut.out);
    assert.ok(cut.out.includes('改用 .\\runtime\\node.exe scripts\\wxmp.mjs fetch "链接"'), cut.out);

    // without runtime\ the node on the PATH runs
    rmrf(join(skill, "runtime"));
    const sys = await runCmd(cmd, "doctor", S.env, base);
    assert.match(sys.out, /\[ OK \] Node\.js\s+v[\d.]+（需要 ≥ 22\.13）  \S.*node\.exe/, sys.out);
    assert.doesNotMatch(sys.out, /随附的便携版/);
    const cutSys = await runCmd(cmd, '"fetch" "https://mp.weixin.qq.com/s?__biz=MTIzNDU2Nzg5MA=="', S.env, base);
    assert.ok(cutSys.out.includes('改用 node scripts/wxmp.mjs fetch "链接"'), cutSys.out);
    // with neither, it says how to get Node
    const none = await runCmd(cmd, "version", noNode, base);
    assert.equal(none.code, 1, none.out);
    assert.match(none.out, /node was not found/);
    assert.match(none.out, /winget install OpenJS\.NodeJS\.LTS/);
    assert.match(none.out, /\(wechat-mp-v\.\.\.-with-node-win-x64\.zip\)/);
  } finally {
    S.cleanup();
    rmrf(base);
  }
});

test("package-release --with-node bundles a Node checked against SHASUMS256.txt and refuses one that does not match", { skip: SKIP }, async () => {
  const base = mkdtempSync(join(tmpdir(), "wxmp-release-"));
  // made-up releases, served from this process; the packager picks from the major line it runs on
  const major = Number(process.versions.node.split(".")[0]);
  const ver = `${major}.99.0`;
  const index = [
    { version: `v${major + 1}.0.0`, lts: "Next", files: ["win-x64-zip"] }, // another major line
    { version: `v${major}.100.0`, lts: false, files: ["win-x64-zip"] }, // not LTS
    { version: `v${major}.99.9`, lts: "Test", files: ["linux-x64"] }, // no Windows zip
    { version: `v${ver}`, lts: "Test", files: ["win-x64-msi", "win-x64-zip"] }, // ← the one to pick
    { version: `v${major}.98.5`, lts: "Test", files: ["win-x64-zip"] },
  ];
  const top = `node-v${ver}-win-x64`;
  mkdirSync(join(base, "src", top), { recursive: true });
  writeFileSync(join(base, "src", top, "node.exe"), "not really node");
  writeFileSync(join(base, "src", top, "LICENSE"), "Node.js is licensed for use as follows: (test copy)");
  writeFileSync(join(base, "src", top, "README.md"), "the rest of the archive stays out");
  const archive = join(base, `${top}.zip`);
  assert.equal(spawnSync(TAR, ["-a", "-cf", archive, "-C", join(base, "src"), top], { windowsHide: true }).status, 0);
  const zip = readFileSync(archive);
  let sums = `${"0".repeat(64)}  ${top}.7z\n${sha256(zip)}  ${top}.zip\n`;
  const server = http.createServer((req, res) => {
    if (req.url === "/index.json") return res.end(JSON.stringify(index));
    if (req.url === `/v${ver}/SHASUMS256.txt`) return res.end(sums);
    if (req.url === `/v${ver}/${top}.zip`) return res.end(zip);
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const mirror = `http://127.0.0.1:${server.address().port}/`;
  const pack = (args) => collect(spawn(process.execPath, ["--no-warnings", join(ROOT, "scripts", "package-release.mjs"), ...args], { windowsHide: true }));
  const unpack = (z, dir) => {
    mkdirSync(dir, { recursive: true });
    assert.equal(spawnSync(TAR, ["-xf", z, "-C", dir], { windowsHide: true }).status, 0);
    return join(dir, "wechat-mp");
  };
  try {
    const out = join(base, "out");
    // no --node-version: the newest LTS of this major line that has a Windows zip
    const r = await pack([out, "--with-node", "win-x64", "--node-mirror", mirror]);
    assert.equal(r.code, 0, r.out);
    assert.ok(r.out.includes(`Node v${ver} (win-x64)`), r.out);
    const skill = unpack(join(out, `wechat-mp-v${VERSION}-with-node-win-x64.zip`), join(base, "x"));
    assert.equal(readFileSync(join(skill, "runtime", "node.exe"), "utf8"), "not really node");
    assert.match(readFileSync(join(skill, "runtime", "LICENSE"), "utf8"), /\(test copy\)/);
    assert.equal(existsSync(join(skill, "runtime", "README.md")), true);
    const note = readFileSync(join(skill, "runtime", "README.md"), "utf8");
    assert.ok(note.includes(`v${ver}（win-x64）`), note);
    assert.ok(note.includes(sha256(zip)), "the note gives the archive's checksum");
    assert.ok(note.includes(sha256(Buffer.from("not really node"))), "and node.exe's");
    assert.ok(note.includes(`${mirror.replace(/\/$/, "")}/v${ver}/${top}.zip`), "and where it came from");
    assert.equal(existsSync(join(skill, "wxmp.cmd")), true);
    assert.equal(existsSync(join(skill, "scripts", "wxmp.mjs")), true);

    // the plain package has no runtime folder
    const plain = await pack([out]);
    assert.equal(plain.code, 0, plain.out);
    assert.equal(existsSync(join(unpack(join(out, `wechat-mp-v${VERSION}.zip`), join(base, "y")), "runtime")), false);

    // a download that does not match SHASUMS256.txt is refused, and no package is left behind
    sums = `${"a".repeat(64)}  ${top}.zip\n`;
    const out2 = join(base, "out2");
    const bad = await pack([out2, "--with-node", "win-x64", "--node-version", ver, "--node-mirror", mirror]);
    assert.notEqual(bad.code, 0);
    assert.ok(bad.out.includes(`checksum mismatch for ${top}.zip`), bad.out);
    assert.equal(existsSync(join(out2, `wechat-mp-v${VERSION}-with-node-win-x64.zip`)), false);
    // a version the release does not list, one too old for wxmp, a target without a launcher
    sums = `${sha256(zip)}  node-v${ver}-win-arm64.zip\n`;
    const unlisted = await pack([out2, "--with-node", "win-x64", "--node-version", ver, "--node-mirror", mirror]);
    assert.ok(unlisted.out.includes(`SHASUMS256.txt does not list ${top}.zip`), unlisted.out);
    assert.match((await pack([out2, "--with-node", "win-arm64", "--node-mirror", mirror])).out, /lists no LTS release of Node \d+ for win-arm64: name one with --node-version/);
    assert.match((await pack([out2, "--with-node", "win-x64", "--node-version", "22.12.0"])).out, /too old for wxmp/);
    assert.match((await pack([out2, "--with-node", "darwin-arm64"])).out, /--with-node takes win-x64 or win-arm64/);
    assert.match((await pack([out2, "--node-version", ver])).out, /go with --with-node/);
  } finally {
    server.close();
    rmrf(base);
  }
});
