// 更新 data.enc 里的一类/二类信息默认值（网页上「监控信息」两个框的预填内容）。
// 只改 bundle.monitor，机场库与 Word 模板原样保留；用同一口令重新加密，
// 加密后再解密核对一遍才写盘。
//
// 用法（在仓库根目录）：
//   PREFLIGHT_PACK_KEY='口令' node tools/update-monitor.mjs --show
//       只解密并打印当前一类/二类，不改文件
//   PREFLIGHT_PACK_KEY='口令' node tools/update-monitor.mjs new.json
//       new.json 形如：
//       {
//         "first_add":  ["新一类标题（最新的在前）", ...],
//         "second_add": ["新二类标题", ...],
//         "remove":     ["要删掉的旧行（原文）", ...],
//         "keep": 10
//       }
//       新增的放最前面，接原有各行（去重、去掉 remove 里的），每类截断到 keep 条（默认 10）。
//
// 口令只经环境变量传入，不要写进任何文件或提交记录。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { encryptBundle, decryptBundle } = await import(pathToFileURL(path.join(root, 'js/crypto.js')).href);

const key = process.env.PREFLIGHT_PACK_KEY;
if (!key) {
  console.error('请用环境变量 PREFLIGHT_PACK_KEY 传入口令');
  process.exit(1);
}
const encPath = path.join(root, 'data.enc');
const envelope = JSON.parse(fs.readFileSync(encPath, 'utf8'));
let bundle;
try {
  bundle = JSON.parse(new TextDecoder().decode(await decryptBundle(envelope, key)));
} catch {
  console.error('口令不正确');
  process.exit(2);
}

const arg = process.argv[2];
console.log('当前一类：\n' + bundle.monitor.first_class + '\n\n当前二类：\n' + bundle.monitor.second_class);
if (!arg || arg === '--show') process.exit(0);

const spec = JSON.parse(fs.readFileSync(arg, 'utf8'));
const keep = spec.keep || 10;
const remove = new Set(spec.remove || []);
function merge(added, old) {
  const out = [];
  for (const line of [...(added || []), ...old.split('\n')]) {
    const text = line.trim();
    if (text && !remove.has(text) && !out.includes(text)) out.push(text);
  }
  return out.slice(0, keep).join('\n');
}
bundle.monitor.first_class = merge(spec.first_add, bundle.monitor.first_class);
bundle.monitor.second_class = merge(spec.second_add, bundle.monitor.second_class);

const out = await encryptBundle(new TextEncoder().encode(JSON.stringify(bundle)), key);
const check = JSON.parse(new TextDecoder().decode(await decryptBundle(out, key)));
if (check.monitor.first_class !== bundle.monitor.first_class || check.monitor.second_class !== bundle.monitor.second_class) {
  throw new Error('加密往返核对失败，未写盘');
}
fs.writeFileSync(encPath, JSON.stringify(out));
console.log('\n已写入 data.enc\n新一类：\n' + bundle.monitor.first_class + '\n\n新二类：\n' + bundle.monitor.second_class);
