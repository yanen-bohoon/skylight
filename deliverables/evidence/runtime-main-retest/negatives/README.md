# 负例自检产物

`results.json` 记录 6 个负例的原始退出码、失败码与原件复跑结果；所有负例都被校验器拒绝，两个原件（第 1 轮 A、第 2 轮 B）通过。

负例的完整脱敏 JSON 副本保存在 `cases.tar.gz`（避免仓库里重复存放 6 份约 2.5MB 的轮次数据）：

```
tar -xzf cases.tar.gz
```

解压后可用下列命令复跑任一负例（`--no-artifacts` 跳过截图文件检查；负例只验证校验器）：

```powershell
node scripts/runtime-main-retest/validate.mjs --round cases/delete-one-line.json `
  --manifest manifest.json --expect-label A --expect-round 1 --no-artifacts
```

也可以直接重跑 `negatives.mjs` 从原始轮次重新生成全部负例与结果：

```powershell
node scripts/runtime-main-retest/negatives.mjs --evidence <evidence> --manifest <evidence>/manifest.json
```
