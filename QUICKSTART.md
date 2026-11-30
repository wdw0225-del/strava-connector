# 三分钟装好

给不想读长文档的人。完整说明在 [README.md](README.md)。

---

## 0. 前提

电脑上有 Node.js 18+。终端里输 `node -v`，看到 `v18` 以上就行。
没有就去 <https://nodejs.org/zh-cn> 装 **LTS** 版，装完**关掉终端重开**。

## 1. 双击安装

- **macOS**：双击 `INSTALL-macOS.command`
  被拦下就去 **系统设置 → 隐私与安全性 → 仍要打开**
- **Windows**：双击 `install.cmd`

## 2. 建一个 Strava 应用（约 1 分钟）

向导会打开 <https://www.strava.com/settings/api>，照这样填：

| 字段 | 值 |
|---|---|
| Application Name | 随便写 |
| Category | Training Analysis |
| Website | `https://www.strava.com` |
| Application Description | 随便写 |
| **Authorization Callback Domain** | **`localhost`** ← 只填这串 |

点 **Create**，复制页面上的 **Client ID** 和 **Client Secret**，粘回终端。

## 3. 点 Authorize

浏览器弹出的授权页，点 **Authorize**，看到「授权成功」就关掉网页。

## 4. 重启 AI 客户端

**完全退出程序**再打开（不是新开对话）。
首次连接会问要不要信任 → 点 **信任 / Trust**。

---

## 试一句

> 我这周练了多少？

能返回数字就成功了。

---

## 出问题

```
node bin/strava-mcp.js doctor
```

它会逐项告诉你哪里不对、怎么修。

最常错的一处：**Callback Domain 必须是 `localhost`**，不能带 `http://`、不能带端口。
