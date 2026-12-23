# 思源会议录音发布 Runbook

**集市只发布通用版 `package.zip`。** 首次上架依次完成本地验收、GitHub 正式发布和集市投稿。已收录的插件升级版本后发布即可。自用版只做本地构建和安装。

## 1. 确定发布版本

在 `enhay/siyuan-meeting` 仓库根目录操作。使用 Git、Node.js 22、npm 和 unzip。远端操作需要有发布权限的 GitHub 账号，下文使用已登录的 GitHub CLI。

- 核对 `git status -sb`、`git remote -v`、`git log --oneline origin/main..HEAD` 和 `gh release list`。核实待发布提交均已合入本地 `main`，确认没有无关改动。
- 首版用 `0.1.0`。升级时同步提高 `plugin.json`、`package.json` 的版本，更新 `src/ai.js` 中的 User-Agent。标签使用相同版本号，不加 `v`。
- 用户可见功能、权限或计费变化时更新 [README](../../README.md) 和[使用说明](使用说明.md)。图标使用 160 × 160 的 `icon.png`，预览使用 1024 × 768 的 `preview.png`，只展示虚构会议。
- 执行 `npm run build`，审查并提交本次源码、生成入口和发布资料。打包脚本从 Git HEAD 取文件，工作区里未提交的更新不会进入通用包。

## 2. 构建和验证通用包

在同一个终端逐段执行。任一步失败就先修复，重新提交后再打包。以下检查不会推送代码。

```bash
(
  set -eu
  test "$(git branch --show-current)" = main
  test -z "$(git status --porcelain)"
  npm run build
  git diff --exit-code -- index.js index.css float/index.html
  npm run check
  npm test
  npm run package
  zip=docs/reports/package.zip
  unzip -tq "$zip"
  test "$(unzip -z "$zip" | tail -1)" = "$(git rev-parse HEAD)"
  for file in plugin.json README.md LICENSE icon.png preview.png index.js index.css; do
    unzip -p "$zip" "$file" | cmp - "$file"
  done
  if unzip -Z1 "$zip" | grep -Ei '(^|/)um10s(\.exe)?$'; then
    echo '集市包混入 UM10S 组件'
    exit 1
  fi
  node -e 'const p=require("./plugin.json"); if(p.name!=="siyuan-meeting" || p.version!==require("./package.json").version) process.exit(1); console.log(p.name,p.version)'
)
```

在测试工作空间把压缩包内容解压到 `data/plugins/siyuan-meeting/`，确认该层直接包含 `plugin.json`。启用「会议录音」。升级时先结束并保存录音，停用插件，保留上版安装包和工作空间备份。

| 验收场景 | 通过条件 |
| --- | --- |
| 桌面首次安装 | 未填密钥也能新建会议、录音、暂停、继续、结束。重开会议可回听，原生笔记仍可编辑 |
| 线上会议 | Windows 11 和 macOS 分别检查麦克风与电脑声音。双声道原件回听可辨双方，识别混音不改原件 |
| 导入与手机 | 用 M4A、MP3、WAV 样例检查导入和回听。手机同步后在桌面打开同一会议 |
| 转写与纪要 | 经费用授权后用合成样例验证腾讯云实时与会后识别、时间戳定位、COS 临时对象清理及思源 AI 纪要。模拟服务通过只代表本地流程通过 |

## 3. 发布 GitHub Release

以下操作会修改公开仓库。确认本次发布已获授权，版本号未被使用，且安装包仍对应验收过的提交。

```bash
version=$(node -p "require('./plugin.json').version")
zip=docs/reports/package.zip
git push origin main &&
git tag "$version" "$(git rev-parse HEAD)" &&
git push origin "refs/tags/$version"
```

在 [安装包工作流](https://github.com/enhay/siyuan-meeting/actions/workflows/package.yml) 核对标签与提交，等待通过。工作流只生成构建产物。使用上一步本地验收过的包创建草稿。

```bash
test "$(unzip -z "$zip" | tail -1)" = "$(git rev-parse "$version^{commit}")" &&
gh release create "$version" "$zip" --verify-tag --draft --title "会议录音 $version" --generate-notes
```

在 [Releases](https://github.com/enhay/siyuan-meeting/releases) 核对草稿说明和附件，确认只附加通用包，取消预发布并发布为 Latest。核对下列输出中标签、附件名和公开下载内容。

```bash
gh release view --json tagName,isDraft,isPrerelease,assets --jq '[.tagName,.isDraft,.isPrerelease,.assets[].name]'
curl -fsSL https://github.com/enhay/siyuan-meeting/releases/latest/download/package.zip | cmp - "$zip"
```

## 4. 首次投稿与升级确认

1. 按[思源集市规则](https://github.com/siyuan-note/bazaar/blob/main/README.zh-CN.md) Fork 或同步 `siyuan-note/bazaar`。先查 [plugins.txt](https://github.com/siyuan-note/bazaar/blob/main/plugins.txt)，已收录则直接跳到第 3 步。
2. 在 Fork 的 `plugins.txt` 按字典序仅新增一行 `enhay/siyuan-meeting`。向上游 `main` 提交 PR，按模板确认作者授权、MIT 再分发和集市缓存许可。等待 PR Check 和审核合并。
3. 查看 [Stage 索引更新](https://github.com/siyuan-note/bazaar/actions/workflows/stage.yml)。更新后重启思源，在测试工作空间的集市搜索「会议录音」，核对作者 zhaohua、图标、预览和版本。通过集市安装或升级，复查已有会议和回听。

## 5. UM10S 自用安装

| 平台 | 在已验证的同一提交上操作 |
| --- | --- |
| Windows 11 x64 | 使用 Go 1.26 执行 `npm run package:windows`，可在 Mac 交叉编译。安装 `docs/reports/siyuan-meeting-Windows-UM10S.zip`，确认包内有 `capture/um10s.exe` 和 `capture/Go-LICENSE.txt` |
| macOS | 先安装通用包。在有 Xcode Command Line Tools 的 Mac 上运行 `node tools/build.cjs --um10s`，将 `capture/um10s` 复制到插件同一相对路径并保留执行权限 |

重新启用后按[按键说明](使用说明.md#安装与开始)验证接入绿灯、单击静音与线下暂停、双击开始和保存，退出后确认组件停止。切回通用版时先停用插件，移走原生程序再启用。覆盖解压可能留下旧程序。

## 6. 异常处理

| 现象 | 处理 |
| --- | --- |
| 包里还是旧界面 | 检查生成入口是否提交、压缩包注释是否等于目标提交，以及安装目录是否多套一层 |
| 标签已存在或工作流失败 | 核对远端标签指向和工作流日志。同一提交可重跑失败任务。需要改代码时用新版本，保留已发布标签 |
| PR Check 失败 | 在原 PR 查看报错，优先查公开 Latest、包名、版本和根目录文件。修复后等自动复检，无需重复投稿 |
| 升级未出现 | 检查清单版本是否递增、Stage 日志和 [stage-fail 问题](https://github.com/siyuan-note/bazaar/issues?q=is%3Aissue+is%3Aopen+label%3Astage-fail) |
| 新版影响录音或保存 | 暂停推广。先保存当前录音并备份工作空间和本机待恢复文件，保留原附件与任务目录。确认旧版能读现有数据后再停用并装回已验收包。公开修复使用更高版本，重新走构建、验收与发布流程 |
