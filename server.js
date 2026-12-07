const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');

// .env を読み込む(値は画面やログに出さない)。既に環境変数があればそちらを優先
function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2];
    }
  }
}
loadEnv();

const PORT = Number(process.env.PORT) || 3000;
const MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const MAX_UTTERANCES = 10;
const MAX_CALLS = 40;
const MAX_EVENT_LENGTH = 300;
const PASS_WORD = 'パス';
const PAGES = { '/': 'index.html', '/chair.html': 'chair.html' };
// 共有用パスワード(未設定ならパスワードなし)。ユーザー名は何でもよい
const APP_PASSWORD = process.env.APP_PASSWORD || '';

function isAuthorized(req) {
  if (!APP_PASSWORD) return true;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const password = Buffer.from(decoded.slice(decoded.indexOf(':') + 1));
  const expected = Buffer.from(APP_PASSWORD);
  return password.length === expected.length && crypto.timingSafeEqual(password, expected);
}

const AGENTS = [
  {
    id: 'joy',
    name: '喜',
    icon: '😊',
    persona: 'あなたは「喜び」そのものです。出来事のうれしい面、ぱっと明るくなる面を最大限に熱く語ってください。',
  },
  {
    id: 'anger',
    name: '怒',
    icon: '😠',
    persona: 'あなたは「怒り」そのものです。理不尽さ、許せない点を最大限に激しく主張してください。',
  },
  {
    id: 'sad',
    name: '哀',
    icon: '😢',
    persona: 'あなたは「悲しみ」そのものです。切なさ、失ったものへの寂しさを最大限に深く語ってください。',
  },
  {
    id: 'fun',
    name: '楽',
    icon: '😆',
    persona: 'あなたは「楽しさ」そのものです。ふざけて、笑いながら、面白がって語ってください。',
  },
];

const RULES = [
  '日本語で、1〜3文・80文字程度で発言してください。',
  '感情が伝わるように、「！」「？」「💢」「😭」「w」などを多用してください。文脈に合わない記号を使ってもかまいません。',
  '他の人の発言に賛成・反論・からかいで反応してかまいません。',
  '議論をまとめたり結論を出したりしなくてかまいません。',
  '「喜:」「怒:」などの名前やラベルは発言に付けないでください。',
];

async function callGroq(system, user) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('GROQ_API_KEY が設定されていません (.env を確認してください)');

  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 1.0,
      max_tokens: 1024,
      reasoning_effort: 'low',
    }),
  });
  if (!res.ok) throw new Error(`Groq APIエラー (ステータス ${res.status})`);

  const data = await res.json();
  return data.choices[0].message.content.trim();
}

function isPass(text) {
  return text.replace(/[\s。．.！!]/g, '') === PASS_WORD;
}

// 終了条件(いずれか):
// - 全員が1回以上発言し、直前の発言者以外の全員が続けてパスした
// - 発言数が MAX_UTTERANCES に達した
// 未発言のエージェントは必ず発言し、直前の発言者は連続させない
async function runDebate(event) {
  const transcript = [];
  const spoken = new Set();
  const passed = new Set();
  let last = null;

  for (let calls = 0; calls < MAX_CALLS && transcript.length < MAX_UTTERANCES; calls++) {
    const unspoken = AGENTS.filter((a) => !spoken.has(a.id));
    const candidates = unspoken.length
      ? unspoken
      : AGENTS.filter((a) => a.id !== last && !passed.has(a.id));
    if (candidates.length === 0) break;

    const speaker = candidates[Math.floor(Math.random() * candidates.length)];
    const canPass = spoken.has(speaker.id);

    const system = [
      speaker.persona,
      '',
      'ルール:',
      ...RULES.map((r) => `- ${r}`),
      ...(canPass ? [`- 言うことが何もなければ、「${PASS_WORD}」とだけ答えてください。`] : []),
    ].join('\n');

    const history = transcript.length
      ? transcript.map((u) => `${u.name}: ${u.text}`).join('\n')
      : '(まだ発言はありません)';
    const user = [
      `出来事: ${event}`,
      '',
      'これまでの議論:',
      history,
      '',
      `あなた(${speaker.name})の番です。発言してください。`,
    ].join('\n');

    const text = await callGroq(system, user);
    if (text === '' || (canPass && isPass(text))) {
      passed.add(speaker.id);
      continue;
    }

    transcript.push({ id: speaker.id, name: speaker.name, icon: speaker.icon, text });
    spoken.add(speaker.id);
    passed.clear();
    last = speaker.id;
  }

  return transcript;
}

// 議長: 星の数(1〜5)で各人の発言の重みを決めて最終結論を出す
function parseWeights(raw) {
  const weights = {};
  for (const agent of AGENTS) {
    const n = Number(raw && raw[agent.id]);
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      throw new Error('星の数は1〜5で指定してください');
    }
    weights[agent.id] = n;
  }
  return weights;
}

async function runChair(event, utterances, weights) {
  const system = [
    'あなたは議長です。喜・怒・哀・楽の4人による議論を聞き、中立かつ冷静に最終結論を出してください。',
    '各人には、ユーザーが設定した「重要度」(星1〜5)があります。重要度は、その人の発言を判断にどれだけ反映させるかの重みです。重要度が高い人の発言ほど強く反映し、低い人の発言は参考程度にとどめてください。',
    '',
    '出力は次の3つの見出しの順に書いてください(必ず従ってください):',
    '',
    '【今の気持ち】',
    '喜・怒・哀・楽の全員の発言と重要度を総合して、その人が今どう思っているかを一言で決めてください。感情を1つずつ列挙しないでください。',
    '「」で囲んだ一言のセリフで書き、感情が伝わるように「！」「？」「💢」「😭」「w」などを多用してください。',
    '',
    '【議長の結論】',
    '上の【今の気持ち】を前提にして、結論を2〜3文で書いてください。',
    '議長らしく中立かつ冷静な文章にしてください。',
    '',
    '【判断理由】',
    'なぜその気持ちと結論になったのかを、どの感情の発言をどの程度重視したかを含めて2〜3文で書いてください。',
    '',
    '日本語で答えてください。Markdown記号(**、#、- など)は使わず、プレーンテキストで書いてください。',
  ].join('\n');

  const weightLines = AGENTS.map((a) => `${a.name}: 重要度 ${weights[a.id]} / 5`).join('\n');
  const history = utterances.map((u) => `${u.name}: ${u.text}`).join('\n');
  const user = [
    `出来事: ${event}`,
    '',
    '各人の重み:',
    weightLines,
    '',
    '議論の内容:',
    history,
    '',
    '議長として最終結論を出してください。',
  ].join('\n');

  return callGroq(system, user);
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 50 * 1024) {
        reject(new Error('リクエストが大きすぎます'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (!isAuthorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Inside Out"', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('パスワードが必要です');
    return;
  }

  if (req.method === 'GET' && PAGES[req.url]) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'public', PAGES[req.url])));
    return;
  }

  if (req.method === 'POST' && req.url === '/api/chair') {
    try {
      const { event, utterances, weights } = JSON.parse(await readBody(req));
      if (typeof event !== 'string' || event.trim() === '' || event.length > MAX_EVENT_LENGTH) {
        sendJson(res, 400, { error: `出来事は1〜${MAX_EVENT_LENGTH}文字で入力してください` });
        return;
      }
      if (!Array.isArray(utterances) || utterances.length === 0 || utterances.length > MAX_UTTERANCES) {
        sendJson(res, 400, { error: '議論の内容が不正です' });
        return;
      }
      // 名前は喜怒哀楽のIDから決め直し、本文だけをクライアントから受け取る
      const cleaned = utterances.map((u) => {
        const agent = AGENTS.find((a) => a.id === u.id);
        if (!agent || typeof u.text !== 'string') throw new Error('議論の内容が不正です');
        return { name: agent.name, text: u.text.slice(0, 500) };
      });
      const verdict = await runChair(event.trim(), cleaned, parseWeights(weights));
      sendJson(res, 200, { verdict });
    } catch (err) {
      console.error(err.message);
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/api/debate') {
    try {
      const { event } = JSON.parse(await readBody(req));
      if (typeof event !== 'string' || event.trim() === '' || event.length > MAX_EVENT_LENGTH) {
        sendJson(res, 400, { error: `出来事は1〜${MAX_EVENT_LENGTH}文字で入力してください` });
        return;
      }
      const utterances = await runDebate(event.trim());
      sendJson(res, 200, { utterances });
    } catch (err) {
      console.error(err.message);
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

// 外部からアクセスできないよう、自分のPCからのみ受け付ける
server.listen(PORT, '127.0.0.1', () => {
  console.log(`http://localhost:${PORT} で起動しました`);
});
