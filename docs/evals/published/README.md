# Published Benchmark Snapshots

本目录保存通过 Benchmark Studio（「发布并固定结果」）固化到 Git 仓库的不可变测评榜单快照：

- `index.json`：全部已发布快照的元数据索引（置顶状态、标题、通过率、Token 消耗、耗时、Git Commit）。
- `<releaseId>.json`：单次固定发布的完整脱敏快照（含模型榜单、效率前沿散点、题目×模型热力矩阵、Skill 增益诊断、dsh-context 风格样本轨迹摘要及 AI 评测纪要）。

无论部署在公司内网服务器、外网展示节点还是本机离线启动 `scripts/novosense-eval-web`，均会自动加载本目录中的固定榜单，并支持一键导出为单文件离线 HTML 报告。
