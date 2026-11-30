// ETL 纯函数冒烟测试（零网络、零 git 副作用）
// 运行：node tests/smoke.mjs

import { parseFormAnchors, parseMachineMeta, parseIssue, norm, monthOf } from '../scripts/etl.mjs';

let passed = 0;
function eq(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    console.error(`FAIL ${label}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
    process.exit(1);
  }
  passed++;
}

// 1. 表单正文（GitHub Issue Forms 渲染形态：### label + 内容）
const formBody = [
  '### 问题类型',
  '跳过失败（广告没跳过）',
  '',
  '### 目标应用',
  '喜马拉雅',
  '',
  '### 开屏卫士版本',
  '8.1.9',
].join('\n');
eq(parseFormAnchors(formBody), {
  '问题类型': '跳过失败（广告没跳过）',
  '目标应用': '喜马拉雅',
  '开屏卫士版本': '8.1.9',
}, 'form anchors');

// 2. _No response_ 视为空
eq(parseFormAnchors('### 安卓版本\n_No response_'), { '安卓版本': '' }, 'no response');

// 3. 机器上报正文
const machineBody = [
  '## 1. 基本环境',
  '- 应用: 开屏卫士 v8.1.9 (89100) · 通道 local',
  '- 设备: Xiaomi M2012K11AC (munch), Android 14 (SDK 34)',
  '- 上传设备号: d9f8a1（安装内稳定随机标识，用于日志归并关联，非硬件标识）',
].join('\n');
eq(parseMachineMeta(machineBody), {
  appVersion: '8.1.9',
  appVersionCode: '89100',
  deviceId: 'd9f8a1',
  deviceModel: 'Xiaomi M2012K11AC (munch), Android 14 (SDK 34)',
}, 'machine meta');

// 4. norm：去方括号前缀 + 压空白 + 小写
eq(
  norm('[引擎日志] 开屏跳过失败 · Com.Ximalaya.Ting.Android'),
  '开屏跳过失败 · com.ximalaya.ting.android',
  'norm');

// 5. parseIssue：机器上报识别 + PR 标记 + 去重稳定
const machineIssue = {
  number: 42,
  title: '[引擎日志] 开屏跳过失败 · com.ximalaya.ting.android',
  body: machineBody,
  state: 'open',
  created_at: '2026-12-01T08:00:00Z',
  updated_at: '2026-12-01T09:00:00Z',
  closed_at: null,
  labels: [{ name: 'feedback' }],
  comments: 2,
};
const r1 = parseIssue(machineIssue);
eq(r1.source, 'machine', 'source machine');
eq(r1.isPR, false, 'not PR');
eq(r1.machine.deviceId, 'd9f8a1', 'machine deviceId');
eq(monthOf(r1.created), '2026-12', 'month');

// 同标题同应用的另一条 issue 去重哈希一致
const r2 = parseIssue({ ...machineIssue, number: 43 });
eq(r2.dedup, r1.dedup, 'dedup stable');

// PR 排除标记
const pr = parseIssue({ ...machineIssue, pull_request: {} });
eq(pr.isPR, true, 'PR flagged');

// 表单 issue 识别
const formIssue = {
  number: 50,
  title: '问题报告',
  body: formBody,
  state: 'open',
  created_at: '2026-12-02T10:00:00Z',
  updated_at: '2026-12-02T10:00:00Z',
  closed_at: null,
  labels: [],
  comments: 0,
};
eq(parseIssue(formIssue).source, 'form', 'source form');
eq(parseIssue(formIssue).fields['目标应用'], '喜马拉雅', 'form target app');

// 自由文本 issue
const manual = parseIssue({ ...formIssue, body: '随便说说' });
eq(manual.source, 'manual', 'source manual');

console.log(`SMOKE_OK ${passed} assertions passed`);
