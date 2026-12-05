# 04: read_file 连续投影与读取引导

**What to build:** `read_file` 结果超过 8 KiB 投影预算时，回灌模型一个连续前缀窗口（约 7 KiB 正文），替代前 12 行逐行裁切；按完整行与 UTF-8 字符边界截取，附「共 N 行，已显示 X–Y 行；续读用 offset」提示。完整内容仍保存在工具结果快照，`read_tool_result` 分页规则不变。`grep` / `glob` / `apply_patch` 的投影与全局 8 KiB 预算不变。`read_file` 描述增加「同一文件同一范围已读过且内容未变不要重读；大文件先 grep / offset 定位；编辑后只读改动区域」。不新增 `version` 字段，不做机械读取缓存。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `read_file` 超过 8 KiB 时回灌连续前缀窗口（约 7 KiB 正文），不是前 12 条逐行裁切
- [ ] 窗口按完整行与 UTF-8 字符边界截取，不产生半个字符或断行
- [ ] 结果包含「共 N 行，已显示 X–Y 行；续读用 offset」提示
- [ ] `grep` / `glob` / `apply_patch` 的投影与 `TOOL_RESULT_TEXT_BUDGET` 不变
- [ ] 快照仍保存完整内容，`read_tool_result` 可分页补读剩余部分
- [ ] `read_file` 描述增加「未变化不要重读、大文件先 grep/offset、编辑后只读改动区域」；不新增 `version`、不做缓存
- [ ] 投影测试覆盖连续窗口、UTF-8 边界、续读提示、其他工具不变；相关测试全绿
