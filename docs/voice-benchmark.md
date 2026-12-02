# 本地语音识别对比

在 `.scratch/voice-accuracy/samples/` 放入 10–20 段代表性录音。每段建议 5–30 秒，使用 16 kHz、单声道、16 位 PCM WAV。录音及结果只保存在本机，该目录已被 Git 忽略。

同目录建立 `manifest.json`：

```json
{
  "samples": [
    {
      "file": "01.wav",
      "reference": "请检查 React 项目的 TypeScript 配置。",
      "terms": ["React", "TypeScript"]
    }
  ]
}
```

`reference` 是逐字校对的正确文本；`terms` 填该录音中需要保留英文拼写的术语。运行：

```powershell
node scripts/benchmark-voice.mjs
```

脚本使用本机 `~/.codexlike/voice/` 中的识别程序和 `base`、`small`、`large-v3-turbo-q5_0` 模型，依次比较 `base + auto`、`base + zh`、`small + zh`、`turbo-q5 + zh`。输出包括去除空白和标点、统一大小写后的字符错误数、术语命中数和识别程序耗时；逐条文本及汇总保存在样本目录的 `results.json`。耗时包含每次启动识别程序和加载模型，不包含下载、录音停止后的音频准备及界面回填。脚本要求这些模型已缓存在本机；应用首次使用当前默认模型时会自动下载并校验。

`turbo-q5 + zh` 现作为试用默认配置。`base + auto` 是最初配置，`small + zh` 是此前试用的默认配置。2026-12-02 的一段真实录音中，正确文本「系统UI不好看我想重构」共 11 个有效字符；`base + zh` 错 1 字、`small + zh` 错 2 字、`turbo-q5 + zh` 错 0 字，Turbo 识别程序耗时约 16.5 秒。30 秒重复音频通过应用录音按钮到草稿的完整路径，停止到草稿出现约 16.6 秒；这只验证整条路径的等待时间，不代表真实长句的正确率。还需收集 10–20 段真实录音并检查其正确率和等待时间。
