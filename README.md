# Magpie 豆包语音插件

独立的 Doubao Voice 豆包语音供应商插件，提供 OpenAI 兼容的语音合成和一句话语音识别。可在 Magpie 用量卡片查看项目免费额度、预付资源包和当月按量账单。

语音调用使用豆包语音独立 API Key，和火山方舟 Coding Plan 或 Agent Plan 分开。当前支持 7 种配置。

- doubao-seed-tts-3.0，豆包语音 3.0 音色，HTTP JSONL 流式音频
- doubao-seed-tts-2.0，豆包语音 2.0 音色，HTTP Chunked JSONL 流式音频
- doubao-seed-icl-2.0，声音复刻 2.0 音色，使用你在控制台开通的复刻音色
- doubao-seed-asr-2.0 和 doubao-seed-asr-2.0-concurrent
- doubao-seed-asr-1.0 和 doubao-seed-asr-1.0-concurrent，历史兼容版本

实时全双工语音模型、录音文件识别、音频生成、妙记和豆包语音识别 2.5 暂不列入。它们使用不同的会话、任务或多模态接口，Magpie 当前的 provider plugin 不能把它们安全地映射到标准 audio/speech 和 audio/transcriptions。

## 安装

在 Magpie 的插件页面添加 `github:calmaria-cloud/magpie-doubao-voice`，进入供应商「豆包语音 · Doubao Voice」选择登录方式并开启模型。也可在 Magpie 管理机上执行下列命令，按提示输入语音 Key。

    magpie plugin add github:calmaria-cloud/magpie-doubao-voice
    magpie plugin login doubao-voice 1 --no-open

在 Windows、Linux 或 macOS 上运行 Magpie 均由 Magpie 自己提供 Bun 运行时。插件只依赖标准 Web API 和 Node/Bun 内置模块。

## 免费用量和计费用量

**只用语音 API Key** 时，卡片提供「免费额度与资源包」「用量统计」「账单详情」三个控制台入口。已有登录可继续使用。插件不会用语音 Key 尝试读取账单，也不会读取浏览器登录状态。

**要在卡片内自动显示数字**，在本机选择「语音 API Key + 火山只读用量」，或使用第二种登录方式。查看或主动刷新用量可执行后两条命令。

    magpie plugin login doubao-voice 2 --no-open
    magpie quota doubao-voice --json
    magpie quota refresh doubao-voice --json

填写语音 Key、所属项目英文名（默认项目是 `default`）并选择查询范围。使用专用 IAM 子用户或短期 STS 的只读 AK/SK。STS 还需 Session Token，到期后需重新登录。请按所选范围最小授权，避免使用主账号密钥。

| 查询范围 | 所需 OpenAPI 读取操作 | 卡片内容 |
| --- | --- | --- |
| 免费额度和预付包 | `speech_saas_prod` 的 `ResourcePacksStatus` | 已识别的有效免费包与其他预付包逐包显示已用、总量、剩余和可用的到期日期 |
| 同时查账单 | 另需 `billing` 的 `ListBillDetail` | 北京时间当月已匹配语音消费的应付合计，以及各计费项的账单用量、包抵扣和应付金额 |

两项均为**项目级**数据，同一项目的其他 Key、应用和直接调用也可能计入。多个登录指向同一项目时，请勿把各张卡片相加。管理接口的授权范围可能大于单个项目。启用账单后，插件请求该项目各产品的按量消费明细，在内存中按项目、账期、计费类型和已知语音产品筛选。只想查免费包时请选择第一档，无需授权账单。

- 免费包按 `Free_API_Package` 标识区分，按火山返回的计量单位显示，万字数换算为字符。识别包按时长显示。部分服务能查额度但没有对应的语音调用接口。
- 账单使用火山返回的 `Count`、`DeductionCount` 和 `PayableAmount`，按计费项、单位和币种分开。账单可能延迟，未包含预付包购买、退款、调账或尚未识别的新产品。最终金额以费用中心为准。
- 资源包与账单各自查询。无匹配记录、权限不足、分页不完整或金额缺失会提示，不能据此推断免费或零费用。单次刷新最多 20 页，超时 10 秒。纯文字行请读取 `display`，忽略宿主填入的默认百分比。
- 卡片仅供查看，不会自动开通服务、购买套餐或更改路由。免费包用完仍可能产生按量费用。

## 在 Magpie 中调用

插件把模型放在 Magpie 的语音模型列表中。客户端使用标准接口。

    curl "$MAGPIE_BASE/v1/audio/speech"       -H "Authorization: Bearer $MAGPIE_KEY"       -H "Content-Type: application/json"       -d '{"model":"doubao-voice/doubao-seed-tts-3.0","input":"你好，我是小澪","voice":"multi_female_tuanzi_v3_uranus_bigtts","response_format":"pcm","sample_rate":16000}'

识别使用标准 multipart 请求。

    curl "$MAGPIE_BASE/v1/audio/transcriptions"       -H "Authorization: Bearer $MAGPIE_KEY"       -F model=doubao-voice/doubao-seed-asr-2.0       -F file=@utterance.wav       -F language=zh

response_format 支持 mp3、pcm、opus 和 wav。wav 会在插件本地为 PCM 添加 WAV 头。TTS 默认 24 kHz，PCM 可显式指定 16 kHz。插件不保存音频、文字或上游响应。

TTS 2.0 和 ICL 2.0 同样使用 response_format、voice 和 sample_rate 字段。ICL 2.0 必须填写已开通的复刻音色 ID。ASR 的四个模型只改变官方 Resource ID，实际能否调用取决于 API Key 已开通的服务和计费方案。

## 认证与隐私

语音 Key 和可选的管理凭据由 Magpie 插件认证存储保管。管理凭据存入 `plugin-auth.json` 的账号 metadata，请按明文密钥保护该文件、目录和备份。仅在受信任的 Magpie 实例使用，具备用量查看权限的共享用户可能看到项目名和费用。请勿向聊天、工单或仓库提交凭据。

插件将语音请求与管理请求发往各自的官方端点。

- TTS 3.0 voice.cn-beijing.volces.com/api/v3/text-to-speech/
- TTS 2.0 和 ICL 2.0 openspeech.bytedance.com/api/v3/tts/unidirectional
- ASR openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream
- 可选用量查询 open.volcengineapi.com，仅签名上述两个只读操作，禁止重定向

插件不会打印 Key，不会把上游错误正文返回给客户端，也不会把音频和文字写入日志。Magpie 的用量和路由记录仍由 Magpie 自己控制。

## 开发

    npm test

测试使用模拟音频和管理接口响应，包含与火山官方 SDK 对照的签名样例，不访问云端，也不需要 API Key。用量卡片已在隔离 Magpie 中用模拟响应验证，真实 IAM 权限与线上数据仍需按项目验证。

## 许可

MIT

## 官方参考

- [豆包语音产品动态](https://docs.volcengine.com/docs/doubao-voice/product-dynamics-1?lang=zh)
- [一句话语音识别](https://docs.volcengine.com/docs/zh/doubao-voice/unidirectional-streaming-automatic-speech-recognition-websocket.md)
- [豆包语音合成 3.0](https://docs.volcengine.com/docs/zh/doubao-voice/seed-tts-3-0-http-streaming.md)
- [豆包语音合成 2.0 HTTP Chunked](https://docs.volcengine.com/docs/zh/doubao-voice/unidirectional-streaming-text-to-speech-http.md)
- [资源包状态信息](https://docs.volcengine.com/docs/doubao-voice/resource-packs-status-effect-package-status-information?lang=zh)
- [分页查询账单明细](https://docs.volcengine.com/docs/billing-center/list-bill-detail-page-query-bill-details?lang=zh)
- [Magpie 插件说明](https://usemagpie.ai/docs/zh/plugins)
