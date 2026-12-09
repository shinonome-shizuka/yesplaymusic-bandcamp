# YesPlayMusic 的 Bandcamp 播放插件

首版以 YesPlayMusic 3.1.0 桌面版为基线。用户从音乐源选择 Bandcamp，在官方页面登录，打开「音乐库」里的已购专辑或单曲，点歌后使用 YesPlayMusic 原有的播放队列、切歌和进度条。用户也可以把 Bandcamp 的专辑或单曲链接粘贴到搜索框，免登录播放艺人开放的曲目。[YesPlayMusic 插件协议](https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.md)

## 账号登录

1. `signIn()` 调用 `host.webSignIn`，打开 `https://bandcamp.com/login`。以 `https://bandcamp.com/` 为 `cookiesOf`，先用 `["identity"]` 作为 `until` 候选。用户在 Bandcamp 窗口内完成密码或验证操作。取消窗口则结束此次登录。
2. 拿到 Cookie 后，请求 Bandcamp 主站首页。参考 bandcampsync，从 `HomepageApp` 的数据中取 `pageContext.identity.fanId`，验证为正整数，再将它转成字符串作为 YesPlayMusic 的 `Account.id`。用新开的登录窗口验证 Cookie 出现时机，以身份请求成功作为登录完成条件。[bandcampsync 身份验证源码](https://github.com/meeb/bandcampsync/blob/main/bandcampsync/bandcamp.py)
3. 建议默认只在内存保留会话。需要跨重启登录的用户可勾选「在此设备记住登录」，明确提示会话 Cookie 将写入插件数据目录的 `storage.json`。启动时 `account()` 复验身份。确定失效时清除会话并返回 `null`；断网、网页验证或结构变化应允许重试并保留原会话。`signOut()` 清除本地凭据、该账号的收藏索引和缓存，同时丢弃退出前发起的请求结果。日志省略 Cookie 和签名 URL。[宿主登录窗口、设置与存储](https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.md#host-api)

Bandcamp 公布的 OAuth 接口面向厂牌和商品履约伙伴。普通听众登录采用上述网页会话。Windows 联调需覆盖 WebView2，Linux 需覆盖 WebKitGTK 4.1；缺少运行时应说明安装项，并保留公开链接播放入口。[Bandcamp 官方 API](https://bandcamp.com/developer) · [宿主网页登录支持](https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.md#host-api)

## 从收藏到播放

| 用户操作 | 插件接口 | 实现要点 |
| --- | --- | --- |
| 打开音乐库 | `library({kind, offset})` | 用当前 `fan_id`、`count`、`older_than_token` 请求 `POST /api/fancollection/1/collection_items`。专辑页列已购专辑，歌曲页按曲目 ID 去重，含单买歌曲。无数字曲目的商品不计入歌曲数。 |
| 翻页 | 同上 | 按账号和列表类型维护已输出条目及上游游标。宿主的 `offset` 是显示条数，Bandcamp 的游标取自原始条目。同页混有实体商品、单曲、专辑或重复购买时，先过滤再计数，保留本页余项。末页结束，重复游标中止；刷新从第一页重建。 |
| 打开专辑 | `album({id})` | 返回 `{album, tracks}`，保持原曲序。购买记录中优先核对 `tracklists` 与发行物、曲目 ID 的关联；已购专辑可能包含公开页未提供音频的曲目。仅对服务端已明确限制的曲目标记 `unavailable`。 |
| 粘贴链接 | `search({query, kind, offset})` | 首版识别 HTTPS 的 `*.bandcamp.com/album/…` 和 `/track/…`，按宿主请求的类型返回结果。公开页读取 `data-tralbum`，解码 HTML 实体后解析 JSON，从 `trackinfo` 取曲序、时长和格式。关键词全站搜索与艺人自定义域名留待后续。 |
| 点歌、重播 | `stream({id, quality})` | 以稳定曲目 ID 重新定位曲目。已购项目优先解析当前账号可用的流；公开试听取页面实际给出的 `trackinfo[].file`。返回 `AudioStream`，由宿主直连 CDN。可用格式只有 `mp3-128` 时，各音质请求均返回实际 MP3；只有上游确实提供时才选更高音质。 |

收藏列表以 bandcampsync 的请求方式和翻页逻辑为依据。社区实现记载收藏响应可能带逐曲流地址，具体关联键、可用格式和权限仍需用当前账号实测。bandcampsync 的 `redownload_urls` 通往下载流程，一次购买可能对应整张专辑的 ZIP。首版播放路径只使用逐曲流地址。若账户接口未提供音频，只开放该账户或公开页实际可播的曲目，并分别显示购买限制、未发行或暂时无法解析的状态。[收藏请求源码](https://github.com/meeb/bandcampsync/blob/main/bandcampsync/bandcamp.py) · [收藏响应字段参考](https://github.com/har-nick/bandcamp-api-docs/wiki/API-Data-and-Its-Usages) · [公开曲目解析参考](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/bandcamp.py)

## 实现约束

- 交付物由 `plugin.json`、入口 `index.js` 和相对导入的 JS 模块组成。QuickJS 没有 DOM 或 Node.js，页面提取需使用可在 QuickJS 中运行的 HTML 属性解析器。插件直接用宿主 `fetch` 获取元数据，无需 Python、后台服务或本地进程权限。[运行环境](https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.md#runtime)
- 网络权限从 `bandcamp.com`、`*.bandcamp.com`、`*.bcbits.com` 起步。只有主站明确列出的身份与收藏请求可带账号 Cookie。艺人页面、图片和音频 CDN 均使用无凭据请求。校验输入和返回 URL 的协议、主机及重定向；自定义域名首版提示改用 Bandcamp 标准链接。[网络权限](https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.md#pluginjson)
- 曲目和专辑使用带类型前缀的稳定上游 ID，保存可重新解析的发行页和曲目定位信息。队列跨重启仍能找到原曲。账号专属的索引按 `fanId` 隔离，签名音频地址只短暂留在内存。遇到过期地址时，下次解析重新取流；宿主收到地址后的 CDN 错误能否触发自动重取，列入联调。
- 对需要登录的收藏操作使用宿主错误码 `signIn`；确定无播放权时使用 `unavailable`。限流、超时、站点验证和解析失败分别提示重试，不据此清除账号或永久置灰。遇到 `429` 时尊重 `Retry-After`。宿主普通调用限时 30 秒，`stream` 限时 60 秒，因此按需取页与取流，避免在首屏请求中扫描整库。[错误与调用限制](https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.md#errors)

## 开发顺序与验收

| 阶段 | 通过条件 |
| --- | --- |
| 1 · 验证两条播放路径 | 在 YesPlayMusic 安装最小插件。先用公开曲目验证从头播放、拖动、切歌；再用有购买记录的 fan 账号完成网页登录，打开一张已购专辑，播放其中一首公开页没有音频、但 Bandcamp 允许购买者播放的曲目。记录脱敏字段和响应形状。若第二项失败，优先查明账户取流入口，并单独报告已验证范围。 |
| 2 · 完成首版 | 接入收藏分页、专辑详情、链接搜索和队列恢复。验证混合购买记录跨两页无重复或遗漏、单买歌曲只出现一次、空收藏可正常打开、预购中已开放的歌曲仍能播放。重启后从原队列重播同一曲目。 |
| 3 · 回归与打包 | 覆盖取消登录、记住登录、退出换号、Cookie 过期、CDN 地址过期、断网、限流和网页登录运行时缺失。验收退出后私有收藏不可见，换号后旧请求不会写回。确认安装权限与实际请求一致，再打包可从本地文件夹安装的插件。 |

**调研核验（2026-12-09）**：在公开测试曲目上读到一条 `mp3-128` 流，主机为 `t4.bcbits.com`，浏览器媒体元素成功读取约 9.85 秒的音频时长。本次仅核验公开页与音频元数据；YesPlayMusic 实际播放、网页登录与购买者专属曲目均为第一阶段的实机验收项。[公开测试曲目](https://youtube-dl.bandcamp.com/track/youtube-dl-test-song)
