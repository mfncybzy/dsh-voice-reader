# 语音朗读 · Voice Reader（DSH 插件）

把 DeepSeek Harness（DSH）里助手的回复**边生成边念出来**；每条回答下面还有一个喇叭按钮，点一下就能把这条回答从头念一遍。

合成发生在 Host 侧，浏览器只负责排队播放。语音由豆包（火山引擎）TTS 提供。

## 功能

- **流式自动朗读**：助手每写完一句（约 0.4 秒延迟）就开始念，后面边生成边合成，一句接一句。
- **单条点播**：每条回答的操作栏里有一个喇叭图标，点了从头朗读这条回答，再点停止。
- **互不打断地让路**：点播进行中自动朗读暂停，点播结束后自动恢复。
- **只在有人听时才合成**：没有页面订阅该会话时只切句、不发请求，不产生费用。
- **Markdown 感知**：代码块整体跳过，标题/列表/引用会先去掉标记再念。

## 环境要求

- DeepSeek Harness，且运行在 **Web 页面**（`http://127.0.0.1:<port>`）下。
- 一个火山引擎（豆包）语音合成 API Key，并已开通 `seed-tts-2.0` 资源。

> Desktop 壳里页面是 `file://` 加载、请求走 IPC 桥，同源 SSE 路由不可达，所以本插件只在 Web 页面生效。

## 安装

### 方式一：从 GitHub 直接装（推荐）

1. 打开 DSH → 设置 → 插件（Plugins）。
2. 添加插件源，填仓库地址：

   ```
   github:mfncybzy/dsh-voice-reader
   ```

   想锁版本就带上 tag 或 commit：

   ```
   github:mfncybzy/dsh-voice-reader#v0.2.0
   ```

3. 装好后在插件列表里找到 **语音朗读 / Voice reader**，启用它。

### 方式二：本地目录挂载（改代码时用）

```bash
git clone https://github.com/mfncybzy/dsh-voice-reader.git
```

然后在 profile 的 `package.json` 里加一条依赖，指向本地路径，再重新安装依赖：

```json
{
  "dependencies": {
    "dsh-voice-reader": "link:C:/path/to/dsh-voice-reader"
  }
}
```

## 配置 API Key

Key 只在 Host 侧使用，不会下发到浏览器。三种填法，按优先级从高到低：

| 方式 | 做法 |
|---|---|
| 插件配置 `apiKey` | 设置 → 插件 → 语音朗读 → 配置里直接填 |
| 进程环境变量 | 启动 DSH 前 `set VOLC_API_KEY=xxxx` |
| `.env` 文件 | 建一个文件写 `VOLC_API_KEY=xxxx`，把绝对路径填到 `envFile` |

`.env` 文件示例：

```dotenv
VOLC_API_KEY=your_key_here
VOLC_TTS_VOICE=zh_female_vv_uranus_bigtts
```

> 这个 `.env` 已经写进 `.gitignore`，不会被提交。也请不要把 Key 贴进 issue 或截图里。

## 配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 全局开关；关掉后路由返回 503 |
| `apiKey` | 空 | 直接给 Key，优先级最高 |
| `envFile` | 空 | 从该 `.env` 读取 `VOLC_API_KEY` / `VOLC_TTS_VOICE` |
| `voice` | 空 | 音色 ID，留空用 `zh_female_vv_uranus_bigtts`；`S_` 开头按声音复刻资源处理 |
| `speed` | `25` | 语速，豆包取值 -50..100，0 为正常，100 约 2 倍速 |
| `minChars` | `4` | 短于这个长度的句子不念 |
| `maxChars` | `220` | 单次请求字数上限，超长在逗号处切 |
| `maxPending` | `6` | 单会话最多排队的合成任务数 |
| `timeoutMs` | `45000` | 单次合成超时 |

## 怎么用

1. 打开任意会话，输入框下方会出现一个喇叭按钮——这是**自动朗读**总开关，默认开启。
2. 助手每写完一句就开始念；按钮右边的小圆点在朗读时会亮起。
3. 每条回答下面的操作行里有个喇叭图标：点它从头念这条回答，再点一次停止。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/voice-reader/stream?session=ID[&mode=replay]` | SSE，推送 `ready` / `audio` / `replay-done` / `error` 帧 |
| POST | `/voice-reader/replay?session=ID` | 请求体 `{"text":"...","token":"..."}`；202 已开始，409 无订阅者，413 文本过长 |
| POST | `/voice-reader/replay/stop?session=ID&token=TOKEN` | 停止当前点播；token 不匹配则不动 |

更多实现细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## 已知限制

- 只在 Web 页面下工作（同源 SSE 路由），Desktop 壳不可达。
- 一个 SSE 连接对应一个会话；同一会话开两个页面会各播一份。
- 点播一次最多 400 句，请求体上限 1 MB、正文上限 200000 字。
- 代码块不朗读；表格、公式会被压平，念出来效果一般。
- 按句请求，句与句之间可能有几百毫秒间隔。
- 路由没有额外鉴权，靠同源 + loopback 绑定保护，不要把 Web GUI 暴露到非 loopback 地址。

## 本地自测

`test/` 里是不依赖 DSH、也不消耗 TTS 额度的假 Host 测试：

```bash
node test/host-e2e.mjs
node test/host-replay.mjs
node test/host-idle.mjs
```

## 许可

MIT，见 [LICENSE](LICENSE)。
