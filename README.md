# SSH Tools

SSH Tools 是一个基于 Tauri 2 + React + Rust 的桌面 SSH / SFTP / MQTT 工作台，提供 Windows 与 Ubuntu 版本。

## 当前版本

- 版本：`0.3.44`
- Windows：`release/SSHTools-0.3.44.exe`
- Ubuntu 22.04+ x86_64（amd64）：`linux/SSHTools-0.3.44-amd64.deb`

## 安装

### Windows

直接运行 `release/SSHTools-0.3.44.exe`。需要系统已安装 WebView2 Runtime（Windows 10/11 通常已自带）。

### Ubuntu

```bash
sudo dpkg -i linux/SSHTools-0.3.44-amd64.deb
sudo apt-get install -f
```

## 功能

- SSH 终端（含主机分组、密钥/密码认证、跳板机）
- SFTP 文件管理（单文件/批量下载、上传文件与文件夹、重命名、删除、远程目录大小）
- 远程日志查看与关键字高亮
- MQTT Broker 管理与发布/订阅
- 端口转发
- 内置文本编辑器与快捷命令

## 更新记录

### 0.3.44

- 重连改为仅重连当前会话/主机：隐藏终端不再响应按键重连，不会一键把所有断线主机一起重连。

### 0.3.43

- 左侧资源树的分组名称与展开箭头改为与整体 UI 一致的主题绿色，与下方主机名称区分。

### 0.3.42

- 新建分组改为应用内弹窗，不再使用系统原生 prompt；新建后空分组立即显示在左侧资源树中。
- 左侧资源树空白处、分组标题和 MQTT 分组支持右键菜单新建主机、新建分组、新建 Broker。
- 分组重命名、SFTP 新建文件夹/重命名、目录书签命名统一改用应用内输入弹窗。

### 0.3.41

- 恢复终端复制、粘贴成功后的提示弹窗；剪贴板为空、无选中内容或操作失败时给出失败提示。

### 0.3.40

- 从 SFTP / 日志页面或其它会话标签切回终端时自动聚焦终端，无需再点击光标即可继续输入。

### 0.3.39

- 修复终端 `Ctrl+Shift+V` 一次粘贴两份的问题。
- 修复鼠标选中复制或右键复制/粘贴后终端丢失焦点、需要重新点击光标才能继续输入的问题。
- 修复 Linux 下复制内容到系统剪贴板后立即丢失的问题（剪贴板实例改为应用生命周期内复用）。
- 终端复制/粘贴/清空事件按会话隔离，避免多会话同时触发。

### 0.3.38

- 修复 Linux 下 SFTP 本地路径分隔符错误。
- 所有删除类操作改为应用内确认框，Linux WebKitGTK 下取消/确认行为一致。

## 从源码构建

源码位于 `desktop-tauri/`。

```bash
cd desktop-tauri
npm install
npm run build
npx tauri build
```

需要 Node.js 20+、Rust 1.89+ 和 Tauri 2 对应平台依赖。

### Ubuntu 依赖示例

```bash
sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf
```