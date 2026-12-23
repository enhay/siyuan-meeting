# siyuan-meeting

思源会议录音插件：桌面端提供右上角入口、底部录音浮条、原生会议笔记、回听、腾讯云大模型 2.0 实时与会后转写，以及思源 AI 纪要；手机端提供会议列表、内容查看、回听和已有录音导入。支持 M4A（包括苹果语音备忘录）、MP3 和 WAV 导入。

- 使用与安装：[docs/reports/使用说明.md](docs/reports/使用说明.md)
- 交互与视觉设计：[docs/design.md](docs/design.md)
- 实施计划：[docs/plans/2026-10-26-思源会议录音插件.md](docs/plans/2026-10-26-思源会议录音插件.md)
- Delivery 1 采集验证记录：[docs/reports/windows-probe.md](docs/reports/windows-probe.md)

桌面录音面向 Windows 11 和 macOS 27，手机简版面向 iOS 和 Android，使用同一份安装包，要求思源 3.8.7 或以上版本。录音采集窗口使用隔离的 Electron 会话；浮条是独立、不可聚焦、置顶的桌面窗口，macOS 使用原生 panel。界面尺寸与交互参考 anarlog 固定提交 `341ccb3a5636a4e2784a9d4f1177a094d855c1bd`，纪要提示词改编自其 MIT 许可的 enhance 模板，版权与许可文本保留在 `src/prompts.js`。设备采集、权限和长录稳定性需按平台分别验收，当前证据范围见使用说明。

运行检查：

```bash
node tools/build.cjs   # 修改 src/ 后重新生成根目录 index.js 与 index.css
node --run check
node --run test
```

根目录 `index.js` 和 `index.css` 分别由 `src/main.js` + `src/*.js` 和 `src/styles.css` 生成，都是思源插件的入口文件；不要直接编辑它们。

运行 `npm run package` 将当前 Git 提交的插件文件打包到 `docs/reports/package.zip`。先构建并提交入口文件。通用包不含本机生成的 UM10S 原生程序，Windows 和 macOS 均可手动选择系统识别到的麦克风。

macOS 自用按键联动需要 Xcode Command Line Tools。运行 `node tools/build.cjs --um10s`，将生成的 `capture/um10s` 放到已安装插件的同一相对路径，保留执行权限并重新启用插件。

Windows 11 自用版在提交后运行 `npm run package:windows`，需要 Go 1.26。可在 macOS 交叉编译。将 `docs/reports/siyuan-meeting-Windows-UM10S.zip` 解压至插件目录，启用插件即启动 `capture/um10s.exe`。切回通用版时先停用插件并移走原生组件，直接覆盖解压会留下该文件。
