# YesPlayMusic 的 Bandcamp 音乐源

在 YesPlayMusic 桌面版中浏览 Bandcamp 首页推荐、搜索歌曲和专辑，或登录听众账号播放自己的已购收藏。插件适用于 YesPlayMusic 3.1.0 及以上版本。

## 安装

1. 打开 YesPlayMusic 的「设置 → 插件 → 安装插件」。
2. 粘贴 `shinonome-shizuka/yesplaymusic-bandcamp`，核对插件名称和权限后安装。
3. 在「音乐来源」中选择 Bandcamp，打开侧栏「首页」或「搜索」即可开始浏览。

也可以从发布页下载插件 ZIP，解压后选择「从本地文件夹安装」，选中包含 `plugin.json` 的目录。[下载发布包](https://github.com/shinonome-shizuka/yesplaymusic-bandcamp/releases/latest)

## 找音乐

- **首页**按 Bandcamp 官网当前置顶的 Daily 文章展示作品。点击封面查看专辑，点击艺人名可浏览其发行目录。
- **搜索**支持按关键词查歌曲或专辑，显示 Bandcamp 返回的首批匹配结果。已有作品链接时，也可以直接粘贴标准的 `https://艺人.bandcamp.com/album/…` 或 `/track/…` 地址。
- **音乐库**按专辑和歌曲展示已购作品。点歌后可使用播放器的队列、切歌和进度条。可播放的曲目与音质取决于 Bandcamp 为当前账号或公开页面提供的音源。

## 登录与会话

在 Bandcamp 插件卡片选择「⋯ → 登录账号」，在官方网页窗口完成登录。若需重启后继续使用账号，先在插件设置勾选「在此设备记住登录」并保存。已经登录的用户也可以开启此项。

默认会话只保留在内存中。开启记住登录后，会话 Cookie 会写入本机插件数据目录的 `storage.json`。在插件菜单退出账号会清除本地会话和该账号的收藏索引。反馈问题时，请勿附上这个文件。

## 已购 FLAC

在音乐库打开已购歌曲的右键菜单，选择「下载已购 FLAC」。首次使用需要本机安装 Python 3.8 或更新版本（命令名为 `python3`），并在插件菜单勾选「允许运行本地程序」。下载在后台进行，完成后有提示。专辑通常按整个 ZIP 下载，请预留临时文件和解包所需的磁盘空间。

插件会将专辑中能按标题唯一对应到曲目 ID 的 FLAC 存入插件数据目录的 `files/flac/<账号 ID>/`。再次播放时优先使用当前账号的本地 FLAC，其余曲目沿用在线播放。退出登录后文件保留在设备上，可通过删除相应缓存目录释放空间。Bandcamp 须已为这项购买提供 FLAC 下载。

## 网络与代理

默认跟随播放器网络设置。如需单独指定本机 HTTP 代理，在插件菜单允许「运行本地程序」，然后开启「为 Bandcamp 接口指定代理」。插件会调用本机的 `curl`，代理地址留空时使用 `http://127.0.0.1:7890`。可先点「测试连接」，成功后保存。

该设置用于首页、搜索、账号验证、收藏和播放地址解析。网页登录窗口、封面图片及音频 CDN 传输由播放器和系统网络设置控制。

## 开发与测试

插件源文件位于 `bandcamp/`。使用 Node.js 22.12 或更新版本，在仓库根目录运行回归测试，无需安装 npm 依赖。

```sh
node --test tests/plugin.test.mjs
```

这是社区开发的音乐源插件。Bandcamp 名称和图标属于其各自权利人。插件接口参见 YesPlayMusic 文档，收藏分页实现参考了 bandcampsync。[插件开发文档](https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.md) · [bandcampsync](https://github.com/meeb/bandcampsync)
