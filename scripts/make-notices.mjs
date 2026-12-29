// Generates THIRD-PARTY-NOTICES.txt from the packages that actually ship inside app.asar.
// Usage: node scripts/make-notices.mjs [path/to/app.asar] [path/to/package.json]
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const require = createRequire(join(root, "package.json"));
const asar = require("@electron/asar");

export function normalizeAsarPath(path) {
  return path.replaceAll("\\", "/").replace(/^\/+/, "");
}

export function componentPackagePaths(entries) {
  const normalized = entries.map(normalizeAsarPath);
  const hasNodeModules = normalized.some((f) => f === "node_modules" || f.startsWith("node_modules/"));
  const files = normalized.filter((f) => /^node_modules\/.+\/package\.json$/u.test(f));
  if (hasNodeModules && files.length === 0) {
    throw new Error("app.asar contains node_modules but no component package.json files");
  }
  return [...new Set(files.map((f) => f.slice("node_modules/".length, -"/package.json".length)))].sort();
}

export function buildNotices(arch, pkg) {
  const entries = asar.listPackage(arch);
  const dirs = componentPackagePaths(entries);
  const read = (p) => {
    try { return asar.extractFile(arch, normalizeAsarPath(p)).toString("utf8"); } catch { return null; }
  };
  const comps = [];
  for (const n of dirs) {
    const dir = "node_modules/" + n;
    let ver = "?", lic = "?", author = "";
    try {
      const j = JSON.parse(read(dir + "/package.json"));
      ver = j.version ?? "?";
      lic = typeof j.license === "string" ? j.license : "?";
      const a = j.author;
      author = typeof a === "string" ? a : (a?.name ?? "");
    } catch {}
    let copyright = "";
    for (const cand of ["/LICENSE", "/LICENSE.md", "/LICENSE.txt", "/LICENCE", "/NOTICE"]) {
      const t = read(dir + cand);
      if (t === null) continue;
      const first = t.split("\n").map((l) => l.trim()).filter((l) => /^copyright\s+(\(c\)|©|\d)/i.test(l)).slice(0, 1)[0];
      if (first !== undefined) { copyright = first.slice(0, 120); break; }
    }
    if (copyright === "" && author !== "") copyright = "Copyright (c) " + author;
    comps.push({ n, ver, lic, copyright });
  }
  const rows = comps.map((c) => "| " + c.n + " | " + c.ver + " | " + c.lic + " | " + c.copyright + " |").join("\n");
  const text = [
    "XIOM 第三方组件与许可声明",
    "======================================================================",
    "产品：XIOM（Windows 桌面大模型路由器）",
    "版本：" + (pkg.version ?? "?"),
    "本文件随安装包发布，列出随 XIOM 一起分发的全部第三方组件及其许可。",
    "各组件的完整许可原文同时保留在程序包的 app.asar 内（node_modules/<组件>/LICENSE），",
    "并在本目录的 licenses/ 下按许可类型提供了全文副本。",
    "",
    "一、XIOM 自有代码",
    "----------------------------------------------------------------------",
    "main.mjs / backend.mjs / gateway.mjs / snapshot.mjs / repair-accounts.mjs /",
    "renderer/ 及 scripts/ 为 XIOM 自有代码，以 MIT 许可发布（全文见源码仓库根目录 LICENSE），",
    "Copyright (c) 2026 XIOM contributors。",
    "",
    "关于被修改的上游文件（MIT 要求注明）：随包分发的 node_modules/dsh-xdpool/lib/client.js 等",
    "文件是 XD Pool 的修改版，由源码仓库的 scripts/strip-community.mjs 与 scripts/patch-*.mjs",
    "在打包前生成。修改内容限于：移除上游的交流群/Star 入口与对应文案、调整若干界面文案与图标、",
    "修正显示与协议转换缺陷。上游的版权与许可声明（node_modules/dsh-xdpool/LICENSE）完整保留，",
    "未被移除或替换；原始来源见下节。",
    "",
    "二、随包分发的上游程序（非 npm 目录形式）",
    "----------------------------------------------------------------------",
    "1) dsh-xdpool 3.0.7",
    "   许可：MIT    版权：Copyright (c) 2026 XDTrees",
    "   来源：https://github.com/XDTrees/dsh-xdpool",
    "   说明：本项目内嵌其运行时文件，并在打包时应用少量补丁（即上文所说的「修改版」，见第一节）",
    "         补丁由源码仓库 scripts/ 下的 patch-*.mjs / strip-community.mjs 生成。许可证原文见 app.asar 内",
    "         node_modules/dsh-xdpool/LICENSE。",
    "",
    "2) channel-pack（dsh-xdpool/vendor/channel-pack）",
    "   许可：MIT    版权：Copyright (c) 2026 Jet",
    "   来源：https://gitee.com/iJetLi/deepseek-harness-codearts （提交 345f0a07b22713c0ae189ca7d8b97ec4f64626c6）",
    "   说明：该目录为上游的完整拷贝并重命名，出处与许可证不变；另见其 NOTICE.md 与 LICENSE。",
    "",
    "3) Electron / Chromium / Node.js",
    "   许可：MIT 及多项第三方许可",
    "   说明：Electron 运行时由安装包内置，其许可文本与 Chromium 第三方许可清单在安装目录内",
    "         （LICENSE、LICENSES.chromium.html）。",
    "",
    "三、随包分发的 npm 依赖（共 " + comps.length + " 个）",
    "----------------------------------------------------------------------",
    "| 组件 | 版本 | 许可 | 版权声明 |",
    "| --- | --- | --- | --- |",
    rows,
    "",
    "四、许可全文所在位置",
    "----------------------------------------------------------------------",
    "MIT            → licenses/MIT.txt（逐组件版权行见上表；原文另见各组件 LICENSE）",
    "Apache-2.0     → licenses/APACHE-2.0.txt",
    "BSD-3-Clause   → licenses/BSD-3-Clause.txt",
    "ISC            → licenses/ISC.txt",
    "0BSD            → licenses/0BSD.txt",
    "Unlicense      → licenses/Unlicense.txt",
    "",
    "五、说明",
    "----------------------------------------------------------------------",
    "1. 本声明依据实际随包内容生成；修改依赖后应重新生成（源码仓库 npm run notices）。",
    "2. 若与任一组件自身 LICENSE 文本不一致，以该组件 LICENSE 为准。",
    "3. XIOM 不使用任何商业 SDK；渠道凭据由使用者本人在「登录通道」登录后保存在本机。",
    "",
  ].join("\n");
  return { text, components: comps };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arch = process.argv[2] ?? join(root, "release", "win-unpacked", "resources", "app.asar");
  const pkg = JSON.parse(readFileSync(process.argv[3] ?? join(root, "package.json"), "utf8"));
  const { text, components } = buildNotices(arch, pkg);
  writeFileSync(join(root, "THIRD-PARTY-NOTICES.txt"), text, "utf8");
  console.log("THIRD-PARTY-NOTICES.txt: " + components.length + " components, " + Buffer.byteLength(text) + " bytes");
}
