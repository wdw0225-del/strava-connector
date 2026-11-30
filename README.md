# Strava Connector

**让 AI 助手直接读懂你的 Strava 训练数据。** 装一次，之后直接用中文问就行：

> 「我这周练了多少」
> 「今年骑了多少公里」
> 「我的记录有重复上传吗」
> 「上周三那次骑行，分段配速怎么样」

零依赖、纯本地、约 3 分钟装完。支持 WorkBuddy / Claude Desktop / Cursor / Windsurf / Trae。

**[⬇ 下载最新版 zip](https://github.com/wdw0225-del/strava-connector/releases/latest)** · 解压后双击安装入口，照着向导走。只想看代码就 `git clone`。

> 包名、命令、数据目录统一叫 `strava-mcp`（它本身就是个 MCP 服务器），仓库名用 `strava-connector` 只是为了对外好认。下面所有命令以 `strava-mcp` 为准。

---

## 目录

- [装之前先看这两条](#装之前先看这两条)
- [安装](#安装)
- [第一次使用](#第一次使用)
- [能问什么](#能问什么)
- [常见问题](#常见问题)
- [命令参考](#命令参考)
- [隐私与安全](#隐私与安全)
- [这个包里有什么](#这个包里有什么)

---

## 装之前先看这两条

**1. 需要 Node.js 18 或更高版本（免费）。**

不确定有没有？打开「终端」（Windows 是「PowerShell」），输入：

```
node -v
```

显示 `v18.x` 以上就跳过这步。显示 `command not found` 或版本低于 18，去 <https://nodejs.org/zh-cn> 下载 **LTS** 版，一路下一步装完，**把终端关掉重开**。

**2. 每个人都要自己创建一个 Strava API 应用。**

这不是麻烦，是 Strava 的规定：开发模式的应用只能被创建者本人授权。好处很直接——**你的数据不经过任何第三方服务器，账号凭据只存在你自己电脑上**。整个流程大约 1 分钟，向导会带着你填。

---

## 安装

### macOS

写完把文件夹放在一个**你不会删的位置**（比如「文稿」里），因为程序就在这里运行，删了就得重装。

1. 双击 **`INSTALL-macOS.command`**
2. 如果 macOS 提示「无法打开，因为来自身份不明的开发者」：
   打开 **系统设置 → 隐私与安全性**，页面下方会有一行提示，点 **「仍要打开」**
3. 终端窗口会跑起来，按提示往下走

> 双击没反应？打开「终端」，把文件夹拖进去得到路径，然后输入：
> `cd ` + 拖进来的路径 + 回车，再输入 `bash install.sh` + 回车。

### Windows

1. 双击 **`install.cmd`**
2. 按提示往下走

> 如果窗口一闪就没了，说明 Node.js 没装好，先看上面第 1 条。

### 其他系统 / 手动安装

```bash
bash install.sh          # 安装向导
node bin/strava-mcp.js doctor   # 任何时候出问题，先跑这个
```

---

## 第一次使用

向导会走三步，中途只会问你一次东西。

### 第 1 步：创建 Strava 应用，拿两个值

浏览器会自动打开 <https://www.strava.com/settings/api>。照这张表填：

| 字段 | 填什么 |
|---|---|
| Application Name | `我的训练助手`（随便写） |
| Category | `Training Analysis` |
| Website | `https://www.strava.com`（随便一个合法网址） |
| Application Description | `个人训练数据查看` |
| **Authorization Callback Domain** | **`localhost`** |

最后一行是唯一容易错的地方：**只填 `localhost` 这 9 个字母**，不要加 `http://`，不要加端口，不要加斜杠。

勾选同意条款 → 点 **Create**。页面顶部会出现：

- **Client ID** —— 一串数字
- **Client Secret** —— 一串字符

回到终端，把这两个值粘进去（粘贴用 `Cmd+V` / `Ctrl+V`，终端里不会显示星号，粘对了就行）。

### 第 2 步：点授权

浏览器会再弹一次，是 Strava 的授权页，点 **Authorize**。看到「授权成功」就可以关掉那个网页了。

### 第 3 步：重启 AI 客户端

安装程序会自动把配置写进你电脑上的 AI 客户端。你只需要：

1. **完全退出**客户端（不是新开对话，是退出程序再打开）
2. 首次连接时它会问要不要信任这个 MCP 服务器 → 点 **信任 / Trust / 允许**

这一步只能你点。MCP 服务器能读你的数据，所以客户端要你亲口确认一次才放行，这是刻意的设计。

> 没自动检测到你的客户端？运行 `node bin/strava-mcp.js register`，它会把需要粘贴的配置片段打印出来。

---

## 能问什么

装好之后，用你平时说话的方式问就行：

| 你想知道 | 就这样问 |
|---|---|
| 最近练得怎么样 | 「我这周练了多少」「最近一个月训练量怎么样」 |
| 年度总量 | 「我今年骑了多少公里」 |
| 某次活动细节 | 「上周三那次骑行，平均心率多少」 |
| 训练结构 | 「我这个月有氧和强度各占多少」 |
| 数据质量 | 「我的记录有重复上传吗」「为什么统计和 Strava 显示的不一样」 |
| 设备问题 | 「我哪台设备上传的记录最多」 |

底层是 12 个工具，常用的就三个：

| 工具 | 干什么 |
|---|---|
| `strava_activity_summary` | 按时间窗口汇总，**默认已剔除多设备重复上传的记录** |
| `strava_dedupe_scan` | 扫描重复记录，只读，不改数据 |
| `strava_auth_status` | 授权状态和 API 限流余量，出问题先看这个 |

---

## 常见问题

**Q：填完凭据，浏览器里报 `redirect_uri` 无效 / `Bad Request`**

Authorization Callback Domain 填错了。回 <https://www.strava.com/settings/api> 把它改成 `localhost`（只有这 9 个字母），保存，再跑一次 `node bin/strava-mcp.js auth`。

**Q：报 `Invalid client_id` 或 `Invalid client secret`**

复制时漏了字符。回设置页重新复制**整串**，注意别把前后的空格带进去。

**Q：说我没权限 / `Authorization Error`**

授权时漏勾了权限。跑 `node bin/strava-mcp.js auth` 重新授权一次，向导会自动申请完整权限。

**Q：装好了，但 AI 里看不到这些工具**

按顺序排查：

1. 是不是**只新开了对话**，没有退出程序？必须完全退出再打开。
2. 客户端里有没有出现「信任 / Trust」的提示？点了没有？
3. 跑 `node bin/strava-mcp.js doctor`，看「已接入」那一行。

**Q：报错 `429` / 提示限流**

Strava 免费额度是每 15 分钟 100 次读取。等几分钟（额度在整点 0/15/30/45 分重置）就好。频繁扫全年数据容易碰到，把时间范围缩小一点。

**Q：我的统计数和 Strava 网页上显示的不一样，谁对？**

大概率是**你有多台设备在同时上传同一次活动**（手表 + 码表最常见），Strava 的年度汇总会把重复的也算进去。跑 `node bin/strava-mcp.js dedupe --csv 重复清单.csv` 能看到具体是哪几条，清单里每条都带直链。

**Q：重复的记录能自动删吗？**

不能，故意不做。删除不可逆，而且删错了很难发现。这个工具只负责**告诉你哪条该删**，动手的永远是你自己。

**Q：问「今年骑了多少」，AI 给的数和 Strava 网页不一致**

两个可能：一是你有多台设备重复上传（用 `dedupe` 查）；二是它把「最近 365 天」当成了「今年」。后者现在由 `period: ytd` 处理，正常不会错——如果对不上，让它显式传 `period: "ytd"` 再问一次。

**Q：想换账号 / 换一台电脑**

换账号：`node bin/strava-mcp.js auth`。换电脑：把整个文件夹拷过去，重新装一遍即可——凭据和 token 不在文件夹里，所以每个账号要各自授权一次。

**Q：怎么彻底卸载**

```
node bin/strava-mcp.js uninstall --purge
```

然后手动删掉这个文件夹。

---

## 命令参考

```bash
node bin/strava-mcp.js                # 安装向导（等于 setup）
node bin/strava-mcp.js setup          # 安装向导
node bin/strava-mcp.js auth           # 重新授权 / 换账号
node bin/strava-mcp.js status         # 授权状态、限流余量
node bin/strava-mcp.js doctor         # 体检，逐项给修复建议
node bin/strava-mcp.js register       # 只写客户端配置
node bin/strava-mcp.js unregister     # 只撤客户端配置
node bin/strava-mcp.js summary --period ytd            # 今年至今
node bin/strava-mcp.js summary --days 30 --sport Ride  # 最近 30 天骑行
node bin/strava-mcp.js dedupe --period ytd --csv 重复清单.csv
node bin/strava-mcp.js devices --days 90
node bin/strava-mcp.js migrate        # 从旧版 WorkBuddy 目录导入凭据
node bin/strava-mcp.js uninstall --purge
```

时间窗口有三种写法，`--period` 最不容易错：

| 写法 | 含义 |
|---|---|
| `--period ytd` | 今年 1 月 1 日至今 |
| `--period this_month` / `this_week` | 本月 / 本周（周一起） |
| `--period last_30_days` | 最近 30 天 |
| `--days 7` | 最近 7 天 |
| `--since 2026-06-01` | 指定起点 |

> ⚠️ **`--days 365` 是「最近 365 天」，不是「今年」。** 12 月用时两者能差一个多月。问「今年」一律用 `--period ytd`。

`sport` 支持大类：`Ride` 会一并算上山地、虚拟骑行、电助力；`Run` 含越野跑；`Walk` 含徒步。

加 `--json` 可以拿到机器可读的输出，方便自己再加工。

---

## 隐私与安全

- **不经过任何服务器。** 你的请求从这台电脑直接发到 `www.strava.com`，没有中间人。
- **凭据只在本机。** 存在 `~/.strava-mcp/`，文件权限 `600`（只有你自己的账号能读）。
- **没有遥测。** 不收集、不上报任何东西。
- **只读。** 申请的权限是 `read`、`activity:read_all`、`profile:read_all`，**没有任何写入或删除权限**，从协议层面就不可能改动你的 Strava 数据。
- **代码可查。** 零第三方依赖，总共约 2700 行（含测试），全部在你面前的文件夹里。

---

## 这个包里有什么

```
strava-mcp/
├── INSTALL-macOS.command   macOS 双击安装
├── install.cmd             Windows 双击安装
├── install.sh              安装脚本（找 node、查版本）
├── bin/strava-mcp.js       命令行入口
├── server.js               MCP 服务（stdio JSON-RPC）
├── src/
│   ├── strava.js           Strava API 客户端（token 自动续期）
│   ├── oauth.js            授权流程（本地回调，不用手抄 token）
│   ├── dedupe.js           多设备重复记录识别
│   ├── report.js           汇总逻辑（工具和命令行共用同一口径）
│   ├── store.js            凭据存储（0600 权限、原子写入）
│   ├── mcpConfig.js        自动写入各 AI 客户端配置
│   └── ui.js               终端输出
├── test/run.js             自测（22 项，不联网）
└── README.md / QUICKSTART.md / CHANGELOG.md
```

想验证它没被改过、或者自己动手改，先跑：

```bash
node test/run.js
```

---

## 给想改代码的人

几个不明显的坑，改之前值得知道：

1. **`refresh_token` 会轮换。** Strava 每次刷新都发一个新的 refresh_token，旧的立刻失效。必须落盘新值，否则下次刷新就废了。这也意味着**两个进程不能同时用同一份 token 文件**。
2. **`access_token` 只有 6 小时。** 提前 5 分钟静默续期，用户无感。
3. **设置页给的 token 只有 `read` 权限。** 拿它调活动接口会 401，很容易被误判成「过期」。必须走一次 `authorization_code`。
4. **401 有两种。** token 过期（可自动刷新重试）和 scope 不足（重试无用，必须重新授权）。代码里靠响应里的 `Authorization Error` 字样区分。
5. **stdio 关闭不能立刻 `exit`。** 还有请求在等 API 响应，提前退会掐掉它们，表现为「工具偶尔没返回」。

去重规则同理：不看距离（不同设备 GPS 精度能差 30%），只看时间重叠；保留哪条按**完整度**打分，而不是设备类型——否则会出现「保留 12 km 残片、删掉 110 km 完整记录」的误判。

---

MIT License · 作者：[你]
