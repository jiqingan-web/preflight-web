// app.js — 纯网页版界面逻辑。原服务端版的 /api/ocr、/api/extract、
// /api/generate 与访问口令（key）机制全部去掉：OCR 用 Tesseract.js 在
// 本机浏览器内跑（chi_sim 主识别、psm 6；若没读出航班号会自动用
// chi_sim+eng 再识别一次兜底；识别前先把图片缩小到长边 2000px 并
// 灰度化提速，worker 在页面打开时就预热），提取与 Word 生成分别调用
// js/extract.js 与 js/docx.js 在本地完成。
//
// 数据加载：优先 fetch 同目录的 data.enc（加密包）→ 口令门 → WebCrypto
// 在内存中解密；不存在 data.enc 时回退到明文 data.json + template.docx
//（本地开发用，tools/pack.mjs --plain 产出）。

import { extractHints, normalizeBoxDate } from './extract.js';
import { generateDocument } from './docx.js';
import { decryptBundle, base64Decode } from './crypto.js';

const $ = (id) => document.getElementById(id);
const browserDom = {
  parse: (xml) => new DOMParser().parseFromString(xml, 'text/xml'),
  serialize: (doc) => new XMLSerializer().serializeToString(doc),
};

let airportData = [];
let templateBytes = null;
let currentFile = null;
let generatedFile = null; // { blob, filename, url }
const selected = new Set();

function status(message, error = false) {
  $('status').textContent = message;
  $('status').className = 'status' + (error ? ' error' : '');
}

function byId(id) {
  return airportData.find((a) => a.id === id);
}

function applyAirports(ids) {
  selected.clear();
  (ids || []).forEach((id) => {
    if (byId(id)) selected.add(id);
  });
  renderAirports();
}

function renderAirports() {
  const chips = Array.from(selected)
    .map((id) => {
      const a = byId(id);
      if (!a) return '';
      const warn = a.needs_review || !(a.details || '').trim() ? '<small style="color:var(--red)">待核查</small>' : '';
      return `<span class="airport-chip">${a.short_name || a.name} · ${a.icao}<small>${a.name}</small>${warn}</span>`;
    })
    .join('');
  $('airports').innerHTML = chips || '<div class="empty">选择截图后自动匹配机场</div>';
}

function applyValues(values) {
  if (values.date) {
    $('date').value = values.date;
    $('date').classList.add('filled');
  }
  // 没认出航班号也要清空，免得上一张截图的航班号留在框里。
  $('flights').value = values.flights || '';
  $('flights').classList.toggle('filled', Boolean(values.flights));
  applyAirports(values.airport_ids);
}

function applyHints(hints) {
  applyValues(hints);
  renderDutyPicker(hints);
}

function renderDutyPicker(hints) {
  const field = $('dutyField');
  const picker = $('dutyPicker');
  picker.innerHTML = '';
  const groups = hints.groups || [];
  if (groups.length < 2) {
    field.style.display = 'none';
    return;
  }
  field.style.display = '';
  const options = [{ label: '全部合并', values: hints, active: true }];
  groups.forEach((group) => options.push({ label: group.date, values: group, active: false }));
  options.forEach((option) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'duty-chip' + (option.active ? ' active' : '');
    btn.textContent = option.label;
    btn.onclick = () => {
      picker.querySelectorAll('.duty-chip').forEach((chip) => chip.classList.remove('active'));
      btn.classList.add('active');
      applyValues(option.values);
    };
    picker.appendChild(btn);
  });
}

// ---------- OCR：Tesseract.js v5（chi_sim 主识别，psm 6） ----------
// 提速三件套（2026-11-22 实测，整页截图 1242×2688）：
// 1. 页面打开就预热 worker：模型下载与初始化不占点击后的时间（模型会
//    缓存在浏览器 IndexedDB，之后打开页面连下载都省了）；
// 2. 只用 chi_sim：比 chi_sim+eng 快约两成，且实测航班号（拉丁字母+
//    数字）识别不差；真读不出航班号时自动切 chi_sim+eng 重识一次；
// 3. 识别前预处理：长边缩到 2000px + 灰度 + 略提对比，再省约两成。

let tesseractPromise = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (tesseractPromise) return tesseractPromise;
  tesseractPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    script.onload = () => resolve(window.Tesseract);
    script.onerror = () => reject(new Error('网页识别组件加载失败，请检查网络。'));
    document.head.appendChild(script);
  });
  return tesseractPromise;
}

let ocrWorkerPromise = null;
let workerLang = 'chi_sim';
function getOcrWorker() {
  if (ocrWorkerPromise) return ocrWorkerPromise;
  ocrWorkerPromise = (async () => {
    const Tesseract = await loadTesseract();
    const worker = await Tesseract.createWorker('chi_sim');
    // 与原服务端一致：--psm 6。
    await worker.setParameters({ tessedit_pageseg_mode: '6' });
    return worker;
  })();
  return ocrWorkerPromise;
}

async function ensureWorkerLang(worker, lang) {
  if (workerLang === lang) return;
  await worker.reinitialize(lang);
  await worker.setParameters({ tessedit_pageseg_mode: '6' });
  workerLang = lang;
}

// 把图片画到长边 ≤2000px 的灰度 canvas 上再识别：像素少了，识别更快，
// 印刷体文字的可读性不受影响。
async function preprocessImage(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const maxSide = 2000;
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    if ('filter' in ctx) {
      ctx.filter = 'grayscale(1) contrast(1.15)';
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    } else {
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const px = img.data;
      for (let i = 0; i < px.length; i += 4) {
        const g = Math.min(255, Math.max(0, (px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114 - 128) * 1.15 + 128));
        px[i] = px[i + 1] = px[i + 2] = g;
      }
      ctx.putImageData(img, 0, 0);
    }
    return canvas;
  } finally {
    bitmap.close();
  }
}

async function browserOcr(file) {
  const worker = await getOcrWorker();
  const canvas = await preprocessImage(file);
  const t0 = performance.now();
  await ensureWorkerLang(worker, 'chi_sim');
  let result = await worker.recognize(canvas, {}, { blocks: true });
  let text = tidyOcrText(result.data.text);
  // 兜底：chi_sim 没读出航班号时，换 chi_sim+eng 再识别一次。收起状态的
  // 飞行计划截图（有「飞行计划」、没有「航班日期 / 航班号」）里本就没有航班号，不必重识。
  const collapsedPlan = /飞行计划/.test(text) && !/航班日期|航班号/.test(text);
  if (!collapsedPlan && !/[A-Z]{2}\d{3,4}/.test(text)) {
    await ensureWorkerLang(worker, 'chi_sim+eng');
    result = await worker.recognize(canvas, {}, { blocks: true });
    text = tidyOcrText(result.data.text);
  }
  // 收起状态的「飞行计划」卡片只有左侧小日期框（如「19,12月」），整页识别
  // 读不出来；没有「航班日期」时，用原图左侧一条单独定位星期标签再逐个识别。
  if (!/航班日期/.test(text)) {
    try {
      const boxes = await planBoxDates(file, collectLines(result.data), canvas.width);
      // 用「；」隔开：空格隔开时「19,12月 20,12月」会被读成「12月20日」。
      if (boxes.length) text += `\n飞行计划日期框：${boxes.join('；')}`;
    } catch (e) {
      console.warn('日期框识别失败', e);
    }
  }
  return { text, seconds: (performance.now() - t0) / 1000 };
}

// tesseract.js 会在汉字之间插空格（「航班 日期」「最 近 经 历」），
// 提取规则按连续汉字写，先把汉字之间的空格去掉。
function tidyOcrText(raw) {
  return String(raw || '')
    .replace(/(?<=[\u4e00-\u9fff])[ \t]+(?=[\u4e00-\u9fff])/g, '')
    .trim();
}

function collectLines(data) {
  if (Array.isArray(data.lines) && data.lines.length) return data.lines;
  const lines = [];
  for (const block of data.blocks || []) {
    for (const paragraph of block.paragraphs || []) lines.push(...(paragraph.lines || []));
  }
  return lines;
}

// 日期框只含数字、逗号和「月」，单独用 eng + 白名单识别最准；按需才加载。
let digitWorkerPromise = null;
function getDigitWorker() {
  if (digitWorkerPromise) return digitWorkerPromise;
  digitWorkerPromise = (async () => {
    const Tesseract = await loadTesseract();
    const worker = await Tesseract.createWorker('eng');
    await worker.setParameters({ tessedit_pageseg_mode: '7', tessedit_char_whitelist: '0123456789,' });
    return worker;
  })();
  digitWorkerPromise.catch(() => {
    digitWorkerPromise = null;
  });
  return digitWorkerPromise;
}

async function planBoxDates(file, lines, ocrWidth) {
  // 每张卡片的航线行（含「(ZUTF)」这类四字码）与左侧日期框同高；日期框
  // 位置按截图宽度的比例定位（实测 1206 宽 iPhone 截图）。
  const bitmap = await createImageBitmap(file);
  const W = bitmap.width;
  const scale = ocrWidth / W;
  const canvas = document.createElement('canvas');
  try {
    canvas.width = Math.max(1, Math.round(W * 0.22));
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if ('filter' in ctx) ctx.filter = 'grayscale(1)';
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
  } finally {
    bitmap.close();
  }
  const rows = [];
  for (const line of lines) {
    if (!/\(\s*Z[A-Z]/i.test(line.text || '')) continue;
    const y = line.bbox.y0 / scale;
    if (rows.some((row) => Math.abs(row - y) < W * 0.08)) continue;
    rows.push(y);
  }
  rows.sort((a, b) => a - b);
  const boxes = [];
  if (!rows.length) return boxes;
  const worker = await getDigitWorker();
  // 先试实测最准的框，认不出再试稍微放宽 / 下移的两个。
  const tries = [
    [0.047, 0.038, 0.105, 0.058],
    [0.045, 0.045, 0.11, 0.058],
    [0.045, 0.03, 0.11, 0.066],
  ];
  for (const y of rows) {
    for (const [fx, fy, fw, fh] of tries) {
      const left = Math.round(W * fx);
      const top = Math.round(y + W * fy);
      const rectangle = {
        left,
        top,
        width: Math.min(canvas.width - left, Math.round(W * fw)),
        height: Math.min(canvas.height - top, Math.round(W * fh)),
      };
      if (rectangle.width <= 0 || rectangle.height <= 0) break;
      const result = await worker.recognize(canvas, { rectangle });
      const box = normalizeBoxDate(result.data.text);
      if (box) {
        boxes.push(box);
        break;
      }
    }
  }
  return boxes;
}

// ---------- 主流程 ----------

async function autoRun() {
  let missingFlights = false;
  $('result').className = 'result';
  generatedFile = null;
  try {
    if (!templateBytes) {
      status('数据尚未解锁或加载完成。', true);
      return;
    }
    if (currentFile) {
      status('正在识别截图并自动生成，请保持页面打开…');
      const { text, seconds } = await browserOcr(currentFile);
      $('ocrText').value = text;
      status(`识别完成（用时 ${seconds.toFixed(1)} 秒），正在自动匹配并生成…`);
      const hints = extractHints(text, airportData);
      applyHints(hints);
      if (!hints.flights) {
        missingFlights = true;
      }
    } else {
      const text = $('ocrText').value.trim();
      if (!text) {
        status('请先从相册选择一张航班截图。', true);
        return;
      }
      status('正在根据文字自动匹配并生成…');
      applyHints(extractHints(text, airportData));
    }
    if (!selected.size) {
      status('没有识别到机场，请检查截图或补充文字。', true);
      return;
    }
    await generate();
    if (missingFlights) {
      status(
        '截图里没有航班号（飞行计划卡片是收起的），航班号一栏已留空。' +
          '请在飞行准备网把每天的卡片点开（右侧蓝色箭头）显示「航班号」后再截图，或手动填写航班号后点“重新生成”。',
        true,
      );
    }
  } catch (e) {
    status(e.message, true);
  }
}

async function generate() {
  const airport_ids = Array.from(selected);
  $('generateBtn').disabled = true;
  $('generateBtn').textContent = '正在生成…';
  $('result').className = 'result';
  status('正在写入模板并校验 Word 文件…');
  try {
    const result = await generateDocument(
      {
        date: $('date').value,
        flights: $('flights').value,
        airport_ids,
        first_class: $('firstClass').value,
        second_class: $('secondClass').value,
      },
      { airports: airportData, templateBytes, JSZip: window.JSZip, dom: browserDom },
    );
    const blob = new Blob([result.bytes], {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    if (generatedFile && generatedFile.url) URL.revokeObjectURL(generatedFile.url);
    generatedFile = { blob, filename: result.filename, url: URL.createObjectURL(blob) };
    $('download').href = generatedFile.url;
    $('download').setAttribute('download', generatedFile.filename);
    $('result').className = 'result show';
    const warnings = result.warnings || [];
    status(
      `已自动填写：日期 ${$('date').value}，航班号 ${$('flights').value}；机场 ${result.airports.join('、')}。请校对后保存 Word。` +
        (warnings.length ? ` ⚠ ${warnings.join('；')}` : ''),
      warnings.length > 0,
    );
    $('result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    status(e.message, true);
  } finally {
    $('generateBtn').disabled = false;
    $('generateBtn').textContent = '重新生成（用当前信息）';
  }
}

async function shareWord() {
  if (!generatedFile) {
    status('请先生成 Word 文档。', true);
    return;
  }
  try {
    const file = new File([generatedFile.blob], generatedFile.filename, { type: generatedFile.blob.type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: '航前信息简述表' });
      status('已打开系统分享菜单，可选择“存储到文件”或 Word。');
    } else {
      const link = document.createElement('a');
      link.href = generatedFile.url;
      link.setAttribute('download', generatedFile.filename);
      document.body.appendChild(link);
      link.click();
      link.remove();
      status('已请求下载。可在浏览器下载列表中找到 Word 文档。');
    }
  } catch (e) {
    if (e.name !== 'AbortError') status(e.message, true);
  }
}

function setFile(file) {
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) {
    status('图片超过 20 MB，请压缩后再试。', true);
    return;
  }
  currentFile = file;
  $('drop').classList.add('has-image');
  $('preview').src = URL.createObjectURL(file);
  status('截图已载入，点击“一键识别并生成 Word”。');
}

$('file').addEventListener('change', (e) => setFile(e.target.files[0]));
['dragenter', 'dragover'].forEach((name) =>
  $('drop').addEventListener(name, (e) => {
    e.preventDefault();
    $('drop').classList.add('drag');
  }),
);
['dragleave', 'drop'].forEach((name) =>
  $('drop').addEventListener(name, (e) => {
    e.preventDefault();
    $('drop').classList.remove('drag');
  }),
);
$('drop').addEventListener('drop', (e) => setFile(e.dataTransfer.files[0]));
$('autoBtn').addEventListener('click', autoRun);
$('generateBtn').addEventListener('click', generate);
$('shareBtn').addEventListener('click', shareWord);

// ---------- 数据加载与口令门 ----------

function startApp(bundle) {
  airportData = bundle.airports;
  templateBytes = bundle.templateBytes;
  renderAirports();
  const monitor = bundle.monitor || {};
  if (monitor.first_class) {
    $('firstClass').value = monitor.first_class;
    $('firstClass').classList.add('filled');
  }
  if (monitor.second_class) {
    $('secondClass').value = monitor.second_class;
    $('secondClass').classList.add('filled');
  }
  $('gate').style.display = 'none';
}

let pendingEnvelope = null;

async function unlock() {
  const passphrase = $('passphrase').value;
  if (!passphrase) {
    $('gateStatus').textContent = '请输入口令。';
    $('gateStatus').className = 'status error';
    return;
  }
  $('unlockBtn').disabled = true;
  $('gateStatus').textContent = '正在解密…';
  $('gateStatus').className = 'status';
  try {
    const plainBytes = await decryptBundle(pendingEnvelope, passphrase);
    const bundle = JSON.parse(new TextDecoder().decode(plainBytes));
    startApp({
      airports: bundle.airports,
      monitor: bundle.monitor,
      templateBytes: base64Decode(bundle.templateDocx),
    });
    status('数据已解锁。模板中的个人信息、自我评价及近期重要文件将保持不变。');
  } catch (_) {
    $('gateStatus').textContent = '口令不正确，请重新输入。';
    $('gateStatus').className = 'status error';
  } finally {
    $('unlockBtn').disabled = false;
  }
}

$('unlockBtn').addEventListener('click', unlock);
$('passphrase').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') unlock();
});

async function init() {
  // OCR 预热：页面一打开就后台加载识别组件与模型（首次含下载，之后
  // 模型走浏览器缓存），等用户输完口令、选好截图时已经就绪。
  getOcrWorker().catch(() => {
    /* 预热失败不打扰用户，点识别时会再重试并报错 */
  });
  // 加密包优先：GitHub Pages 发布的是 data.enc。
  try {
    const response = await fetch('data.enc', { cache: 'no-store' });
    if (response.ok) {
      pendingEnvelope = JSON.parse(await response.text());
      $('gate').style.display = '';
      $('passphrase').focus();
      return;
    }
  } catch (_) {
    /* 继续尝试明文模式 */
  }
  // 明文回退（本地开发）：data.json + template.docx。
  try {
    const dataResponse = await fetch('data.json', { cache: 'no-store' });
    if (!dataResponse.ok) throw new Error('未找到数据文件（data.enc / data.json），请先运行打包脚本：node tools/pack.mjs。');
    const data = await dataResponse.json();
    const templateResponse = await fetch('template.docx', { cache: 'no-store' });
    if (!templateResponse.ok) throw new Error('未找到模板文件 template.docx。');
    startApp({
      airports: data.airports,
      monitor: data.monitor,
      templateBytes: new Uint8Array(await templateResponse.arrayBuffer()),
    });
  } catch (e) {
    status(e.message, true);
  }
}

init();
