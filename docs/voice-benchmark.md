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

脚本使用本机 `~/.codexlike/voice/` 中的识别程序和 `base`、`small` 模型，依次比较 `base + auto`、`base + zh`、`small + zh`。输出包括去除空白和标点、统一大小写后的字符错误数、术语命中数和识别程序耗时；逐条文本及汇总保存在样本目录的 `results.json`。耗时包含每次启动识别程序和加载模型，不包含下载、录音停止后的音频准备及界面回填。

`small + zh` 现已作为默认配置供实际测试。`base + auto` 用于看相对原有配置的变化；评估是否保留 `small` 默认值时，以 `base + zh` 为基线：目标是 `(base-zh 错误字符数 - small-zh 错误字符数) / base-zh 错误字符数` 至少达到 20%，且术语结果改善。另需在应用内用 30 秒录音实测停止录音到草稿出现的时间不超过 60 秒；脚本的识别程序耗时不能替代这项验收。
