# 离线内网测速 GUI

一个面向新办公室内网验收的本地 Web 工具。服务器启动后绑定 `0.0.0.0`，同一内网内的手机和 PC 可以通过服务器内网 IP 访问 GUI，自助执行链接速度测试、漫游测试，并在 PC 端使用 `iperf3` 做专业压力测试。

## 启动

```powershell
npm install
npm run build
npm start
```

启动后终端会列出可访问地址，例如：

```text
Offline LAN tester listening on http://192.168.x.x:4173
```

手机可直接打开该地址。移动端页面用于轻量测速和漫游记录；专业压力测试需要在 PC 端页面执行。

## 安装 iperf3

Windows 推荐使用 winget：

```powershell
winget install --id ar51an.iPerf3 --source winget
```

Windows 如果已安装 Chocolatey，也可以使用：

```powershell
choco install iperf3 -y
```

macOS 推荐使用 Homebrew：

```bash
brew install iperf3
```

安装后验证：

```bash
iperf3 --version
```

本工具会自动查找 Windows winget/Chocolatey 目录，以及 macOS Homebrew/MacPorts 常见目录。若仍找不到，可以设置环境变量 `IPERF3_PATH` 指向 `iperf3.exe` 或 `iperf3` 的完整路径，然后重新启动本工具。

## 功能

- 链接速度测试：下载 Mbps、上传 Mbps、延迟、抖动、错误率。
- 专业压力测试：PC 端通过服务器侧 `iperf3` 执行 TCP 压测，移动端不执行浏览器压测。
- 漫游测试：持续心跳和轻量吞吐采样，记录断连、恢复、延迟峰值和人工点位标记。
- 历史记录：测试结束后命名保存到本机 SQLite，并支持导出 HTML、CSV、JSON。

## iperf3 压测流程

1. 在运行本工具的服务器电脑安装 `iperf3`，或设置 `IPERF3_PATH`。
2. 在目标 PC 上运行：

```powershell
iperf3 -s -p 5201
```

3. 在本工具的 PC 页面选择“极限压测”，填写目标 PC IP、端口、时长、并发流和方向后开始测试。

浏览器不再作为极限压测引擎。移动端页面只用于轻量测速和漫游记录，避免手机浏览器内存、电池和调度策略影响压测结果。

## 边界

浏览器版不读取 Wi-Fi AP、BSSID、RSSI 或系统级信号强度。漫游测试只基于浏览器可观测的连接质量、吞吐、延迟、断连和恢复事件。
