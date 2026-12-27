#!/usr/bin/env node
/**
 * 零人工审批：历史 grant CLI 入口已停用，不再签发或改写任何 grant 文件。
 */
console.error('人工 grant 签发已停用；Host 按项目令牌作用域、目标绑定、动作影响与撤权记录自动判定');
process.exitCode = 2;
