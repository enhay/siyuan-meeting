# 会议录音

在思源里边开会边记笔记。会后点击转写里的时间戳，听回当时的原话，再把决定和待办整理成纪要。录音保存在思源附件中，笔记、转写和纪要都是可编辑的思源文档。

## 录下第一场会议

1. 点击桌面端右上角的话筒，选择「新建会议」。
2. 在「录音设备」中选择麦克风。线下会议只采集麦克风，线上会议还会采集电脑播放的声音。线上开会建议戴耳机。
3. 点击「开始录音」。切到其他应用后，仍可用底部浮条暂停、继续或结束录音。
4. 结束后打开「转写」回听。已有录音可以直接导入，支持 M4A、MP3 和 WAV。

只录音、记笔记和回听无需配置云服务。首次录音请允许思源访问麦克风。macOS 线上录音还需要屏幕与系统音频录制权限，共享整个屏幕时对方可以看到录音浮条。

## 从转写找到原话

在「插件设置 → 腾讯云与 COS」填写自己的 SecretId、SecretKey。实时字幕需要开通腾讯云实时语音识别大模型 2.0，密钥需具备语音识别与 GetUserAppId 权限。会后识别另需开通录音文件识别大模型 2.0，填写私有 COS 存储桶默认域名，允许读写和删除桶内 `siyuan-meeting/` 下的临时文件。

- 线上录音保留双声道，转写时混为单声道。模型区分说话人后，可把编号改成姓名，用关键词查找原话。
- 识别前可添加人名、项目名等热词，单场会议的调整不影响其他会议。
- 在「纪要」里选择材料并点击「生成纪要」。只用笔记也能生成，需要先配置思源 AI。

## 数据与费用

录音前请征得参会者同意。完成的会议资料随思源工作空间的同步设置同步。正在录制的会议只能在当前设备继续。

| 功能 | 发送内容与费用 |
| --- | --- |
| 实时转写 | 默认开启。配置密钥后，录音时会向腾讯云发送音频流和已选热词。只想本地录音时，请在开始前关闭「实时转写」。 |
| 会后识别 | 默认自动补齐实时转写缺口。手动重新识别会提交整段并再次计费。处理时本机会暂存一份录音和识别分片，请预留磁盘空间。音频先上传到私有 COS，腾讯云通过限时链接读取，转写保存后删除临时对象。若清理失败，可重试清理。 |
| AI 纪要 | 手动生成时向思源配置的 AI 服务发送所选笔记、转写等材料。 |

语音识别、COS 存储和流量、AI 调用由相应服务商按你的账号计费。插件不提供密钥或额度。「测试会后识别」会提交一秒测试音频，也会产生识别及 COS 请求费用。

## 支持范围

需要思源 3.8.7 或更高版本。桌面录音面向 Windows 11 和 macOS 27。iOS 和 Android 可查看会议、回听和导入录音，导入后同步至桌面端识别。集市版不包含 UM10S 实体按键组件，仍可选择系统识别的麦克风。

[详细使用说明](https://github.com/enhay/siyuan-meeting/blob/main/docs/reports/使用说明.md) · [反馈问题](https://github.com/enhay/siyuan-meeting/issues)

## 开发与打包

[发布 Runbook](https://github.com/enhay/siyuan-meeting/blob/main/docs/reports/思源会议发布Runbook.md) 包含集市投稿、升级、回退和 UM10S 自用安装步骤。

- 交互与视觉设计：[docs/design.md](https://github.com/enhay/siyuan-meeting/blob/main/docs/design.md)
- 实施计划：[docs/plans/2026-10-26-思源会议录音插件.md](https://github.com/enhay/siyuan-meeting/blob/main/docs/plans/2026-10-26-思源会议录音插件.md)
- Delivery 1 采集验证记录：[docs/reports/windows-probe.md](https://github.com/enhay/siyuan-meeting/blob/main/docs/reports/windows-probe.md)

录音采集窗口使用隔离的 Electron 会话；浮条是独立、不可聚焦、置顶的桌面窗口，macOS 使用原生 panel。界面尺寸与交互参考 anarlog 固定提交 `341ccb3a5636a4e2784a9d4f1177a094d855c1bd`，纪要提示词改编自其 MIT 许可的 enhance 模板，版权与许可文本保留在 `src/prompts.js`。设备采集、权限和长录稳定性需按平台分别验收，当前证据范围见使用说明。

用以下命令构建和检查插件。

```bash
node tools/build.cjs   # 修改 src/ 后重新生成根目录 index.js 与 index.css
node --run check
node --run test
```

根目录 `index.js` 和 `index.css` 分别由 `src/main.js` + `src/*.js` 和 `src/styles.css` 生成，都是思源插件的入口文件，请通过构建更新。

运行 `npm run package` 将当前 Git 提交的插件文件打包到 `docs/reports/package.zip`。先构建并提交入口文件。通用包不含本机生成的 UM10S 原生程序，Windows 和 macOS 均可手动选择系统识别到的麦克风。

macOS 自用按键联动需要 Xcode Command Line Tools。运行 `node tools/build.cjs --um10s`，将生成的 `capture/um10s` 放到已安装插件的同一相对路径，保留执行权限并重新启用插件。

Windows 11 自用版在提交后运行 `npm run package:windows`，需要 Go 1.26。可在 macOS 交叉编译。将 `docs/reports/siyuan-meeting-Windows-UM10S.zip` 解压至插件目录，启用插件即启动 `capture/um10s.exe`。切回通用版时先停用插件并移走原生组件，直接覆盖解压会留下该文件。

手动运行 GitHub Actions 或推送与插件版本一致的标签（如 `0.1.0`）会生成 `package.zip` 构建产物。发布时将其附在同版本的 GitHub Release 下。
