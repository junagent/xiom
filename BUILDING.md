# 自己构建 XIOM

XIOM 的安装包**没有代码签名**（那需要每年付费的证书）。所以你有两条路：

1. **校验**你下载到的包，确认它就是本项目发布的那一个字节不差的文件 —— 见「校验下载」；
2. **自己从源码构建**，完全不信任任何二进制 —— 见「构建」，构建完再和我们的包比一次内容。

两条路都不需要付费，也都不需要把任何账号或密钥交给任何人。

---

## 环境要求

| 项目 | 要求 |
| --- | --- |
| 系统 | Windows 10 / 11 x64（安装包本身只能在 Windows 上产出；其它平台上 electron-builder 需要额外配置 wine） |
| Node.js | 20 或更高（推荐 22 LTS） |
| npm | 随 Node 一起安装 |
| 磁盘 | 约 3 GB（node_modules 约 1.2 GB，打包中间产物约 1 GB） |
| 网络 | 需要访问 npm 仓库与 Electron 二进制镜像；之后运行 XIOM 本身完全离线 |
| 时间 | 首次约 10–15 分钟（依赖下载占大头），之后复用 node_modules 约 7 分钟 |

```bash
git clone https://github.com/junagent/xiom.git
cd xiom
node scripts/build-from-source.mjs        # 一条命令，产出两个安装包 + 校验和
```

构建完成后 `release\` 里会有：

- `XIOM Setup <版本>.exe` —— 安装版（NSIS，可自选安装目录、写注册表、带卸载程序）
- `XIOM-Portable-<版本>.exe` —— 便携版（首次运行在 exe 同级创建 `XIOM-data\`，数据随目录走）
- `SHA256SUMS.txt` —— 两个包的 SHA256
- `ASAR-MANIFEST.txt` —— `app.asar` 里每个文件的 SHA256，以及一个总摘要 `asar-tree-sha256`

只想快速看一眼、不要安装包：`node scripts/build-from-source.mjs --dir`（约 6 分钟，产出 `release\win-unpacked\`，直接双击 `XIOM.exe` 就能跑）。

---

## 脚本做了什么

`scripts/build-from-source.mjs` 按顺序执行，任何一步失败就停下并打印原因：

1. **预检** —— Node 版本、`package-lock.json` 是否存在、平台提示；
2. **`npm ci --legacy-peer-deps`** —— 严格按 lockfile 装依赖（`--legacy-peer-deps` 是因为 dsh-* 家族声明了对 cordis 的 peer 版本范围，和 npm 的严格检查有冲突）；
3. **`scripts/apply-patches.mjs`** —— 把 `patches/dsh-xdpool-3.0.7.patch` 应用到 `node_modules/dsh-xdpool`（`npm ci` 的 `postinstall` 已经打过一次，这一步幂等，重复跑不会叠加）；补丁从原版 3.0.7 到修改版是一个可逐行审阅的 unified diff，见下方「为什么要打补丁」；
4. **`node scripts/make-notices.mjs`** —— 重新生成 `THIRD-PARTY-NOTICES.txt`，版本号取自 `package.json`；
5. **`npm test`** —— `node --test`，全部用例（协议契约、账本、账号、渠道、模型目录、上游、限流、诊断包…），不需要网络；
6. **`node scripts/scan-secrets.mjs`** —— 扫描所有受版本控制的文件，确认没有凭据、没有本机绝对路径被带进包；
7. **`electron-builder --win nsis portable`** —— 产出两个安装包，构建时强制 `CSC_IDENTITY_AUTO_DISCOVERY=false`（不签名）；
8. **`node scripts/checksums.mjs`** —— 写 `SHA256SUMS.txt` 与 `ASAR-MANIFEST.txt`。

常用开关：

| 开关 | 作用 |
| --- | --- |
| `--skip-install` | 复用现有 `node_modules`，省几分钟 |
| `--skip-test` / `--skip-scan` | 跳过测试 / 跳过凭据扫描（不建议） |
| `--dir` | 只产出 `release\win-unpacked\`，不生成安装包 |
| `--skip-pack` | 只做准备（装依赖、打补丁、生成声明、跑测试），不打包 |
| `--out <目录>` | 换输出目录 |
| `--registry <URL>` | 指定 npm 仓库（也可用环境变量 `XIOM_NPM_REGISTRY`） |

国内网络建议先设镜像（不改全局 npm 配置）：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
node scripts/build-from-source.mjs --registry https://registry.npmmirror.com
```

---

## 校验下载

### 1. 与发布页的 SHA256 对上

发布页附带 `SHA256SUMS.txt`，里面是每个安装包的哈希。Windows：

```powershell
certutil -hashfile "XIOM Setup 1.1.4.exe" SHA256
# 或
Get-FileHash "XIOM Setup 1.1.4.exe" -Algorithm SHA256 | Format-List
```

macOS / Linux：

```bash
shasum -a 256 -c SHA256SUMS.txt
```

哈希一致 = 你手里的文件和本项目上传的那一份**逐字节相同**，中间没有被替换或截断。

### 2. 与你自己的构建对上（更彻底）

`ASAR-MANIFEST.txt` 记录了 `app.asar` 里每个文件的 SHA256，还有一个把这些哈希串起来的总摘要 `asar-tree-sha256`。自己构建之后：

```bash
node scripts/checksums.mjs        # 在你自己的构建目录里运行
```

把生成的两个文件与发布页的对比：

- **`asar-tree-sha256` 相同** → 你的构建里装的是完全相同的文件，你不需要再信任我们的安装包；
- **不同** → 先看 `ASAR-MANIFEST.txt` 里逐文件哈希，找出具体哪几个文件不同，再判断原因（通常是依赖版本漂移、Node 版本差异、或你在构建前改过源码）。

**为什么 exe 本身不逐字节一致：** NSIS 会把构建时间戳写进安装包，压缩实现也可能随 electron-builder 版本变化，所以同一份源码构建两次，exe 的哈希通常不同。这不是问题 —— 关键是**装进去的东西**（`app.asar` 的内容）一致，而这一层由 `asar-tree-sha256` 覆盖。

---

## 为什么要打补丁（`npm run strip`）

XIOM 复用了 XD Pool（`dsh-xdpool`，MIT）作为渠道与账号层，但以**独立桌面应用**的形式运行，没有 DSH 宿主。补丁做的事只有四类：

1. 去掉面向 DSH 宿主、在 XIOM 里没有对象的 UI（侧栏入口开关、点 Star、交流群二维码）；
2. 品牌与文案替换（图标、名称「账号池」→「路由」等）；
3. 修若干显示与协议转换缺陷（模型名可读化、失败原因透传、MiniMax 工具名、备份加解密…）；
4. 把 `POOL_VERSION` 钉到 `package.json` 的版本号，让版本号只有一个来源。

`node_modules/dsh-xdpool/lib/client.js` 等三个文件因此是**修改版**，这一点在 `THIRD-PARTY-NOTICES.txt` 与说明书 §9 里都写明了；上游 LICENSE 完整保留。

修改本身不再是 18 个在 `predist` 里按顺序做字符串替换的 `scripts/patch-*.mjs` / `scripts/strip-community.mjs`（那些脚本写死过开发机路径、要按依赖版本重新排顺序，也不留一份可审阅的改动记录），而是：

- `patches/dsh-xdpool-3.0.7.patch`：从 npm 上的原版 `dsh-xdpool@3.0.7` 到 XIOM 使用的修改版的完整 unified diff（`lib/client.js`、`lib/index.js`、`vendor/channel-pack/pack.js` 三个文件）；
- `patches/dsh-xdpool-3.0.7.json`：补丁对应的依赖版本与要删除的两个资源文件（社区二维码）；
- `scripts/apply-patches.mjs`：零依赖的应用器，`npm install` 的 `postinstall` 自动运行（`npm run strip` 是同一件事的别名）。精确匹配上下文，不模糊套用；已打过会报告 already，对不上会直接失败并说明是哪个 hunk。升级 `dsh-xdpool` 时重新生成补丁即可，版本号对不上会被拒绝。

---

## 常见问题

**`npm ci` 卡住或失败** —— 多半是网络。加 `--registry https://registry.npmmirror.com`，或检查代理设置。

**`EPERM` / 文件被占用** —— 杀毒软件的实时扫描会锁 `node_modules`。把仓库目录加进排除项，或者关掉 XIOM（托盘图标 → 退出）后重试。

**打包时报端口或文件占用** —— 构建前先退出正在运行的 XIOM：安装版占 8325/8326 端口，便携版还会占 `XIOM-data\`。

**只想跑起来看看源码，不打安装包** —— `npm run build:renderer && npx electron .`（开发模式，数据目录可用环境变量 `XIOM_DATA_DIR` 指到别处，避免污染正式配置）。

**构建出来的版本号和发布页不一致** —— 检出对应的 tag（`git checkout v1.1.4`）再构建，`package.json` 的版本号就是唯一来源。
