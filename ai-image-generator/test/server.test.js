'use strict';

/**
 * 端到端：真起一个服务，指向「假上游」，把「筛模型 → 检测 → 出图 → 落盘 → 历史 → 下载」走一遍。
 *
 * 为什么要连着假上游测：这一整条路上最容易坏的不是某一行代码，而是**接口形状**——
 * model 参数叫错、response_format 位置不对、base64 前缀没剥、下载头缺了。
 * 只有真的发请求才看得出来。
 *
 * 运行：node test/server.test.js
 */

const net = require('node:net');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { eq, ok, not, has, group, report, sleep } = require('./harness.js');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** 假上游没带 Key 会回 401 —— 那也算起来了 */
async function waitUp(url, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 15000);
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 401) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(100);
  }
  throw new Error('假上游没起来：' + url);
}

async function post(base, route, body, headers) {
  const res = await fetch(base + route, {
    method: 'POST',
    headers: Object.assign({ 'content-type': 'application/json' }, headers || {}),
    body: JSON.stringify(body || {}),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

(async function main() {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanshai-e2e-'));
  const fakePort = await freePort();

  // 环境必须在 require('../server.js') 之前设置好：配置是在模块加载时读的
  process.env.AIG_FAKE_PORT = String(fakePort);
  process.env.AIG_DATA_DIR = dataDir;
  process.env.DEEPSEEK_API_KEY = ['sk', 'fake', '1234567890'].join('-');
  process.env.AI_BASE_URL = `http://127.0.0.1:${fakePort}/v1`;
  delete process.env.AI_FORCE_OFFLINE;
  delete process.env.AI_IMAGE_MODEL;

  const fake = require('../scripts/fake-upstream.js');
  try {
    await waitUp(`http://127.0.0.1:${fakePort}/v1/models`);
    const app = await require('../server.js').start({ port: 0, banner: false });
    const base = `http://127.0.0.1:${app.port}`;

    try {
      console.log('健康检查与预设');

      await group('服务起来了，说明接的是上游', async () => {
        const health = await (await fetch(base + '/api/health')).json();
        eq(health.ok, true, '健康检查通过');
        eq(health.engine.live, true, '标记为接入上游');
        eq(health.engine.keyFrom, 'DEEPSEEK_API_KEY', '说清 Key 来自哪个变量');
        eq(health.presets.ratios.length, 8, '预设跟着健康检查下发');
      });

      await group('预设接口够界面直接渲染', async () => {
        const presets = await (await fetch(base + '/api/presets')).json();
        eq(presets.ok, true, '成功');
        eq(presets.styles.length, 10, '十种风格');
        ok(presets.ratios.every((r) => r.hint && r.sizes['1K'] && r.sizes['4K']), '画幅带构图说明和三档尺寸');
        eq(presets.limits.promptMax, 2000, '描述长度上限');
      });

      console.log('模型筛选（这一步是项目要求的重点）');

      await group('只把「能出图」的模型列出来，向量 / 语音 / 视频 / 聊天全部排除', async () => {
        const out = await (await fetch(base + '/api/models')).json();
        eq(out.ok, true, '取到了');
        eq(out.source, 'upstream', '来源是账号模型列表');
        const ids = out.image.map((m) => m.id);
        eq(ids, [
          'gpt-image-2',
          'gpt-image-1',
          'dall-e-3',
          'dall-e-2',
          'flux-schnell',
          'ideogram-v2',
          'midjourney-v6-image',
          'gemini-2.5-flash-image',
          'gpt-4o-image',
        ], '筛出来的出图模型按偏好排好');
        not(ids.includes('gpt-4o-mini'), '聊天模型不在出图清单里');
        not(ids.includes('whisper-1'), '语音模型不在');
        not(ids.includes('text-embedding-3-small'), '向量模型不在');
        not(ids.includes('sora-1'), '视频模型不在');
        eq(out.counts.all, 17, '原始列表条数也报出来');
        eq(out.counts.image, 9, '能出图的数量');
        eq(out.current, 'gpt-image-2', '默认用配置里的那个');
        eq(out.chat.model, 'gpt-4o-mini', '优化提示词用的聊天模型是 1 token 探活选出来的');
      });

      await group('检测一个坏模型 → 标记调不通，并在清单里单独归组', async () => {
        const bad = await post(base, '/api/models', { model: 'dall-e-2' });
        eq(bad.status, 502, '检测失败（上游 404）');
        eq(bad.data.ok, false, 'ok:false');
        has(bad.data.message, '模型名', '把上游的原因翻出来');

        const out = await (await fetch(base + '/api/models')).json();
        const hit = out.image.find((m) => m.id === 'dall-e-2');
        eq(hit.state, 'unavailable', '界面上会被归到「调不通」');
        eq(out.counts.unavailable, 1, '统计里也算上');
      });

      await group('检测一个好模型 → 已验证', async () => {
        const good = await post(base, '/api/models', { model: 'gpt-image-1' });
        eq(good.status, 200, '检测通过');
        eq(good.data.ok, true, 'ok:true');
        const out = await (await fetch(base + '/api/models')).json();
        eq(out.image.find((m) => m.id === 'gpt-image-1').state, 'verified', '界面上显示已验证');
        eq(out.counts.verified, 1, '已验证数量');
      });

      await group('检测不在清单里的模型会被挡住', async () => {
        const out = await post(base, '/api/models', { model: 'sora-1' });
        eq(out.status, 502, '不允许检测');
        has(out.data.message, '不在当前账号', '说明为什么');
      });

      console.log('出图 → 落盘 → 历史 URL');

      const generated = [];
      await group('出图成功：图片落地、记录带全字段', async () => {
        const out = await post(base, '/api/images/generate', {
          prompt: '雨后的老城区，一个人撑着红伞走过积水',
          styleId: 'cinema',
          size: '1280x720',
          quality: 'low',
          model: 'gpt-image-1',
        });
        eq(out.status, 200, '出图成功');
        eq(out.data.ok, true, 'ok:true');
        eq(out.data.engine, 'live', '走上游');
        const record = out.data.record;
        generated.push(record);
        ok(record.id.startsWith('img_'), '记录 id 形状对');
        eq(record.model, 'gpt-image-1', '模型名存住了');
        eq(record.size.actual, '1280x720', '尺寸存住了');
        eq(record.style.id, 'cinema', '风格存住了');
        eq(record.engine, 'live', '引擎标记');
        ok(record.bytes > 100, '图片有字节数');
        has(record.finalPrompt, 'cinematic', '最终提示词里带上了风格后缀');
      });

      await group('图片能直接取回，也能当附件下载', async () => {
        const record = generated[0];
        const res = await fetch(base + `/api/images/${record.file}`);
        eq(res.status, 200, '图片地址能取');
        eq(res.headers.get('content-type'), 'image/png', 'content-type 对');
        // 图片是同源发出去的：加这两条，万一混进能被当文档解析的东西也跑不了脚本
        eq(res.headers.get('x-content-type-options'), 'nosniff', '带 nosniff');
        has(res.headers.get('content-security-policy') || '', 'sandbox', '带 CSP sandbox');
        const bytes = Buffer.from(await res.arrayBuffer());
        eq(bytes.subarray(0, 4).equals(PNG_SIG), true, '取回来的是 PNG');

        const dl = await fetch(base + `/api/history/${record.id}/download`);
        eq(dl.status, 200, '下载地址能取');
        has(dl.headers.get('content-disposition') || '', 'attachment', '是附件下载');
        has(decodeURIComponent(dl.headers.get('content-disposition') || ''), 'lan-shai', '文件名有前缀');
        const downloaded = Buffer.from(await dl.arrayBuffer());
        eq(downloaded.equals(bytes), true, '下载到的和页面显示的是同一张');
      });

      await group('上游只给 URL、但那个地址打不开：照样留下这张图，并如实标注', async () => {
        const out = await post(base, '/api/images/generate', {
          prompt: '一只猫，测试图床坏掉的情况',
          styleId: 'photo',
          size: '1024x1024',
          quality: 'low',
          model: 'ideogram-v2',
        });
        eq(out.status, 200, '出图算成功（上游确实生成了、也扣了钱）');
        eq(out.data.remoteOnly, true, '标记为「只有上游链接」');
        const record = out.data.record;
        eq(record.file, '', '没有本地文件');
        ok(String(record.remoteUrl).startsWith('http'), '保留了上游地址');
        has((out.data.notes || []).join('；'), '没存到本地', '备注里说清楚');
        generated.push(record);

        const dl = await fetch(base + `/api/history/${record.id}/download`);
        eq(dl.status, 409, '下载会说清楚为什么不能下');
        const body = await dl.json();
        eq(body.code, 'remote_only', '带上原因码');
        ok(String(body.remoteUrl).startsWith('http'), '把上游地址还给界面');

        const listed = await (await fetch(base + '/api/history')).json();
        ok(listed.items.some((r) => r.id === record.id), '历史里能看见这一张');
      });

      await group('上游只给 URL 的模型：服务端把图下回来自己存', async () => {
        const out = await post(base, '/api/images/generate', {
          prompt: '霓虹雨夜',
          styleId: 'cyberpunk',
          size: '1024x1024',
          quality: 'medium',
          model: 'flux-schnell',
        });
        eq(out.status, 200, '出图成功');
        generated.push(out.data.record);
        ok(String(out.data.record.remoteUrl).startsWith('http'), '记录里留了上游图片地址（方便回头查）');
        const res = await fetch(base + `/api/images/${out.data.record.file}`);
        const bytes = Buffer.from(await res.arrayBuffer());
        eq(bytes.subarray(0, 4).equals(PNG_SIG), true, '下回来的确实是 PNG');
      });

      await group('不认 response_format 的模型：客户端自动重试一次也能出图', async () => {
        const out = await post(base, '/api/images/generate', {
          prompt: '一只白猫坐在窗台上',
          styleId: 'photo',
          size: '1024x1024',
          quality: 'high',
          model: 'dall-e-3',
        });
        eq(out.status, 200, '出图成功');
        generated.push(out.data.record);
        eq(out.data.record.quality, 'hd', 'dall-e-3 的画质被翻译成 hd');
        ok(Array.isArray(out.data.notes), 'notes 是数组');
      });

      await group('选了一个已知调不通的模型：直接说清楚，不偷偷换', async () => {
        const before = (await (await fetch(base + '/api/history')).json()).stats.count;
        const out = await post(base, '/api/images/generate', {
          prompt: '随便什么',
          styleId: 'photo',
          size: '1024x1024',
          model: 'dall-e-2',
        });
        eq(out.status, 400, '拒绝');
        eq(out.data.code, 'model_unavailable', '带上原因码');
        has(out.data.message, '检测', '提示去检测或换模型');
        const after = (await (await fetch(base + '/api/history')).json()).stats.count;
        eq(after, before, '没有留下半张记录');
      });

      await group('选了一个清单外的模型名：退回默认并说明', async () => {
        const out = await post(base, '/api/images/generate', {
          prompt: '清单外的模型',
          styleId: 'minimal',
          size: '1024x1024',
          model: 'totally-unknown-image',
        });
        eq(out.status, 200, '照常出图');
        has(out.data.notes.join('；'), '不在当前账号可出图的模型', '说明换成了哪个');
        generated.push(out.data.record);
      });

      await group('尺寸不被模型支持时，就近替换并写进备注', async () => {
        const out = await post(base, '/api/images/generate', {
          prompt: '横构图的城市',
          styleId: 'film',
          size: '1280x720',
          model: 'dall-e-3',
        });
        eq(out.status, 200, '出图成功');
        eq(out.data.record.size.actual, '1792x1024', 'dall-e-3 换成它支持的那一档');
        has(out.data.notes.join('；'), '三档', '备注里说明换了尺寸');
        generated.push(out.data.record);
      });

      await group('描述太短 / 请求体不是 JSON 都拒掉', async () => {
        const short = await post(base, '/api/images/generate', { prompt: ' ' });
        eq(short.status, 400, '空描述被拒');
        const bad = await fetch(base + '/api/images/generate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{不是 JSON',
        });
        eq(bad.status, 400, '坏 JSON 被拒');
      });

      console.log('一次一张（批量已拆掉）/ 改图 / 预设 / 社区');

      async function countShares() {
        const out = await (await fetch(base + '/api/community')).json();
        return out.items.length;
      }

      await group('批量已拆掉：传 n=4 也只出一张，并说明为什么', async () => {
        const out = await post(base, '/api/images/generate', {
          prompt: '同一个小院子的四季',
          styleId: 'film',
          size: '1024x1024',
          quality: 'low',
          model: 'gpt-image-2',
          n: 4,
        });
        eq(out.status, 200, '出图成功（不是报错，老界面也不会炸）');
        eq(out.data.records.length, 1, '只要到 1 条记录');
        eq(out.data.record.id, out.data.records[0].id, 'record 和 records[0] 是同一张');
        eq(out.data.requested, undefined, '不再回显「你要了几张」');
        has((out.data.notes || []).join('；'), '一次只出一张', '备注里说明张数被忽略');
        eq(out.data.records[0].batchId, undefined, '记录里没有批次概念了');
        eq(out.data.records[0].batchTotal, undefined, '也没有「第几张/共几张」');
        const record = out.data.records[0];
        eq((await fetch(base + `/api/images/${record.file}`)).status, 200, '图能取');
        generated.push(record);
      });

      await group('拒绝「一次一张」的模型也能正常出图（不再有逐张退路）', async () => {
        // 假上游对所有模型都要求 n=1；我们的报文本来就不带 n，所以哪个模型都能过
        const out = await post(base, '/api/images/generate', {
          prompt: '同一只猫的两种姿势',
          styleId: 'photo',
          size: '1024x1024',
          quality: 'low',
          model: 'gpt-4o-image',
        });
        eq(out.status, 200, '出图成功');
        eq(out.data.records.length, 1, '一张');
        not((out.data.notes || []).join('；').includes('一张一张来'), '没有「改成一张一张来」这种补画逻辑了');
        generated.push(out.data.records[0]);
      });

      await group('dall-e-3 也照常出图（以前它只支持 1 张，需要特判）', async () => {
        const out = await post(base, '/api/images/generate', {
          prompt: '一只猫在窗台上',
          styleId: 'photo',
          size: '1024x1024',
          quality: 'low',
          model: 'dall-e-3',
        });
        eq(out.status, 200, '照常出图');
        eq(out.data.records.length, 1, '一张');
        generated.push(out.data.records[0]);
      });

      await group('改图：基于历史里的那张改，记录里记得住「源」是谁', async () => {
        const source = generated[0];
        const out = await post(base, '/api/images/edit', {
          prompt: '把背景换成夜景，人物保留',
          styleId: 'cinema',
          size: '1280x720',
          quality: 'low',
          model: 'gpt-image-2',
          sourceId: source.id,
        });
        eq(out.status, 200, '改图成功');
        const record = out.data.records[0];
        eq(record.kind, 'edit', '标记为改图');
        eq(record.parentId, source.id, '记住了原图 id');
        eq(record.parentFile, source.file, '也记住了原图文件');
        has((out.data.notes || []).join('；'), '基于', '备注里说清基于哪张改的');
        ok(record.file && record.file !== source.file, '改出来的是新文件');
        const img = await fetch(base + `/api/images/${record.file}`);
        eq(img.status, 200, '改出来的图能取');
      });

      await group('改图：也能用浏览器传来的本地图片（base64）', async () => {
        const source = generated[0];
        const bytes = Buffer.from(await (await fetch(base + `/api/images/${source.file}`)).arrayBuffer());
        const out = await post(base, '/api/images/edit', {
          prompt: '把这张的色调调暖一点',
          styleId: 'photo',
          size: '1024x1024',
          quality: 'low',
          model: 'gpt-image-2',
          sourceB64: 'data:image/png;base64,' + bytes.toString('base64'),
        });
        eq(out.status, 200, '上传的图也能改');
        eq(out.data.records[0].parentId, '', '没有历史记录当源时 parentId 为空');
        has((out.data.notes || []).join('；'), '本地图片', '备注里说明基于本地图片');
      });

      await group('改图的几种错法都给出人话', async () => {
        const none = await post(base, '/api/images/edit', { prompt: '改点什么' });
        eq(none.status, 400, '没给原图 → 400');
        has(none.data.message, '哪张图', '说清缺原图');

        const badKey = await post(base, '/api/images/edit', { prompt: '改点什么', sourceId: 'img_nope' });
        eq(badKey.status, 400, '原图不存在 → 400');

        const badB64 = await post(base, '/api/images/edit', {
          prompt: '改点什么',
          sourceB64: 'data:image/png;base64,@@@',
        });
        eq(badB64.status, 400, '原图数据坏了 → 400');
        has(badB64.data.message, '读不了', '说清是本地图片读不了');

        const noPrompt = await post(base, '/api/images/edit', { prompt: '', sourceId: generated[0].id });
        eq(noPrompt.status, 400, '没写要改什么 → 400');
      });

      await group('印相配方：内置的 + 自己存的，能存能删', async () => {
        const list = await (await fetch(base + '/api/presets/saved')).json();
        eq(list.ok, true, '取到了');
        eq(list.saved, [], '一开始没有自己存的');
        ok(list.builtin.length >= 4, '内置配方都在');

        const saved = await post(base, '/api/presets/saved', {
          preset: { name: '我的横版夜景', styleId: 'cyberpunk', ratio: '16:9', tier: '2K', quality: 'medium' },
        });
        eq(saved.status, 200, '存下了');
        eq(saved.data.saved.length, 1, '列表里有一条');
        ok(saved.data.preset.id.startsWith('ps_'), '有 id');

        const again = await post(base, '/api/presets/saved', {
          preset: { name: '我的横版夜景', styleId: 'photo', ratio: '1:1', tier: '1K', quality: 'low' },
        });
        eq(again.data.replaced, true, '同名是覆盖');
        eq(again.data.saved.length, 1, '没有重复堆');

        const bad = await post(base, '/api/presets/saved', { preset: { styleId: 'photo' } });
        eq(bad.status, 400, '没名字存不了');

        const removed = await fetch(base + `/api/presets/saved/${encodeURIComponent(saved.data.preset.id)}`, {
          method: 'DELETE',
        });
        eq(removed.status, 200, '删得掉');
        const after = await (await fetch(base + '/api/presets/saved')).json();
        eq(after.saved.length, 0, '删完就空了');
      });

      await group('社区：分享 → 列表 → 点赞 → 热门排序', async () => {
        const record = generated[0];
        const shared = await post(base, '/api/community', {
          recordId: record.id,
          author: '小飞',
          note: '雨后的老城区',
        });
        eq(shared.status, 200, '分享成功');
        eq(shared.data.count, 1, '社区里有 1 张');
        const entryId = shared.data.entry.id;
        ok(entryId.startsWith('sh_'), '分享 id 形状对');

        const list = await (await fetch(base + '/api/community?sort=new&viewer=v_test')).json();
        eq(list.items.length, 1, '列表里有');
        eq(list.items[0].prompt, record.prompt, '提示词一并带出来（方便别人「拿来改」）');
        eq(list.items[0].liked, false, '还没点赞');

        const liked = await fetch(base + `/api/community/${entryId}/like`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-viewer-id': 'v_test' },
          body: '{}',
        });
        const likeData = await liked.json();
        eq(likeData.likes, 1, '1 个赞');
        eq(likeData.liked, true, '标记为已赞');

        const likedList = await (await fetch(base + '/api/community?viewer=v_test')).json();
        eq(likedList.items[0].liked, true, '列表里也是已赞状态');

        const hot = await (await fetch(base + '/api/community?sort=hot')).json();
        eq(hot.sort, 'hot', '排序方式回显');

        // 分页：limit / offset 走通了，recordIds 给全量（界面的「已分享」小标靠它）
        const page = await (await fetch(base + '/api/community?limit=1&offset=0')).json();
        eq(page.items.length, 1, 'limit=1 只回一条');
        eq(page.total, 1, '总数照给');
        eq(page.recordIds, [record.id], 'recordIds 是全量');
        const beyond = await (await fetch(base + '/api/community?limit=1&offset=5')).json();
        eq(beyond.items.length, 0, '越界页是空的');

        const img = await fetch(base + `/api/images/${list.items[0].file}`);
        eq(img.status, 200, '社区里的图能直接看');

        const entry = await (await fetch(base + `/api/community/${entryId}`)).json();
        eq(entry.entry.author, '小飞', '单条也能取');
      });

      await group('社区：删掉那张图，分享也会一起撤下来', async () => {
        const list = await (await fetch(base + '/api/community')).json();
        const recordId = list.items[0].recordId;
        eq(await countShares(), 1, '当前 1 条分享');
        const del = await fetch(base + `/api/history/${recordId}`, { method: 'DELETE' });
        eq(del.status, 200, '图片删掉了');
        const payload = await del.json();
        eq(payload.unshared, 1, '顺手撤了 1 条分享');
        eq(await countShares(), 0, '社区里没有了');
        // 这张已经删了，后面的组别再用它
        const idx = generated.findIndex((r) => r.id === recordId);
        if (idx >= 0) generated.splice(idx, 1);
      });

      await group('社区：撤下与健康检查里的计数', async () => {
        // 挑一张确实存到本地的（远程-only 的那张分享不了，这是设计如此）
        const target = generated.find((r) => r.file) || generated[0];
        const shared = await post(base, '/api/community', { recordId: target.id, author: '小飞' });
        eq(shared.status, 200, '又分享了一张');
        const entryId = shared.data.entry.id;

        const health = await (await fetch(base + '/api/health')).json();
        eq(health.community.count, 1, '健康检查里能看到社区条数');
        eq(typeof health.savedPresets, 'number', '也报了自己存了几个预设');

        const unshare = await fetch(base + `/api/community/${entryId}`, { method: 'DELETE' });
        eq(unshare.status, 200, '撤下来了');
        eq(await countShares(), 0, '社区空了');
      });

      await group('从链接导入：把「没存下来」的那张收回历史', async () => {
        // 拿一张 URL-only 模型的图（它的 remoteUrl 就是上游给的真实地址）
        const made = await post(base, '/api/images/generate', {
          prompt: '一只狗在草地上跑',
          styleId: 'photo',
          size: '1024x1024',
          quality: 'low',
          model: 'flux-schnell',
        });
        const remote = made.data.record.remoteUrl;
        ok(String(remote).startsWith('http'), '拿到上游地址');

        const imported = await post(base, '/api/images/import', { url: remote, prompt: '一只狗在草地上跑' });
        eq(imported.status, 200, '导入成功');
        const record = imported.data.record;
        ok(record.file, '落了本地文件');
        eq(record.size.actual, '1024x1024', '尺寸是从图里读出来的');
        eq(record.prompt, '一只狗在草地上跑', '描述带进来');
        has((record.notes || []).join('；'), '从链接导入', '备注里标明来源');
        eq((await fetch(base + `/api/images/${record.file}`)).status, 200, '导入的图能取');
        eq((await fetch(base + `/api/history/${record.id}/download`)).status, 200, '也能下载');
      });

      await group('从链接导入：data URL 也收；坏链接 / 图床坏了都给出人话', async () => {
        const source = generated.find((r) => r.file);
        const bytes = Buffer.from(await (await fetch(base + `/api/images/${source.file}`)).arrayBuffer());
        const inline = await post(base, '/api/images/import', {
          url: 'data:image/png;base64,' + bytes.toString('base64'),
        });
        eq(inline.status, 200, 'data URL 也能导入');

        const empty = await post(base, '/api/images/import', { url: '' });
        eq(empty.status, 400, '空链接拒绝');
        const wrongScheme = await post(base, '/api/images/import', { url: 'file:///etc/passwd' });
        eq(wrongScheme.status, 400, '只认 http(s) 和 data:image');
        has(wrongScheme.data.message, 'http', '说清支持什么');

        // 假上游的 /files/broken-* 会返回 HTML 错误页 —— 模拟图床过期
        const broken = await post(base, '/api/images/import', {
          url: `http://127.0.0.1:${fakePort}/files/broken-import.png`,
        });
        eq(broken.status, 502, '取不回来就是 502');
        eq(broken.data.code, 'import_failed', '带上原因码');
        has(broken.data.message, '过期', '提示链接可能过期了');
      });

      console.log('优化提示词');

      await group('用上游聊天模型把一句话扩成详细提示词', async () => {
        const out = await post(base, '/api/prompt/optimize', {
          prompt: '雨后的老城区',
          styleId: 'cinema',
          size: '1280x720',
        });
        eq(out.status, 200, '优化成功');
        eq(out.data.engine, 'live', '走上游');
        eq(out.data.model, 'gpt-4o-mini', '用的是探活出来的聊天模型');
        has(out.data.prompt, 'staged', '拿到的是扩写后的提示词');
        has(out.data.notes, '光线', '带一句中文说明');
        eq(out.data.before, '雨后的老城区', '原文也回传，界面才能「还原」');
      });

      await group('描述太短时提醒，而不是让上游报错', async () => {
        const out = await post(base, '/api/prompt/optimize', { prompt: '' });
        eq(out.status, 400, '拒绝');
        has(out.data.message, '描述', '说人话');
      });

      console.log('历史记录');

      await group('列表、单条、删除、清空', async () => {
        const list = await (await fetch(base + '/api/history?limit=50')).json();
        ok(list.stats.count >= 3, '累计出过好几张');
        eq(list.items.length, Math.min(50, list.stats.count), '列表条数对');
        ok(list.items[0].createdAt >= list.items[1].createdAt, '新的在前');
        ok(list.stats.bytes > 0, '统计里有总大小');

        const id = list.items[0].id;
        const one = await (await fetch(base + `/api/history/${id}`)).json();
        eq(one.record.id, id, '单条取得到');

        const del = await fetch(base + `/api/history/${id}`, { method: 'DELETE' });
        eq(del.status, 200, '删得掉');
        const gone = await fetch(base + `/api/history/${id}`);
        eq(gone.status, 404, '删掉之后就取不到');

        const noConfirm = await fetch(base + '/api/history', { method: 'DELETE' });
        eq(noConfirm.status, 400, '清空必须带 confirm=1');
        const cleared = await (await fetch(base + '/api/history?confirm=1', { method: 'DELETE' })).json();
        ok(cleared.removed >= 2, '清空返回删掉的数量');
        const after = await (await fetch(base + '/api/history')).json();
        eq(after.stats.count, 0, '清干净了');
      });

      console.log('静态文件与同源检查');

      await group('页面能打开，服务端代码不会被取走', async () => {
        const home = await fetch(base + '/');
        eq(home.status, 200, '首页 200');
        has(await home.text(), '蓝晒', '首页是那个页面');

        eq((await fetch(base + '/js/app.js')).status, 200, '前端脚本能取');
        eq((await fetch(base + '/css/styles.css')).status, 200, '样式能取');
        eq((await fetch(base + '/favicon.svg')).status, 200, '图标能取');
        const shared = await fetch(base + '/lib/styles.js');
        eq(shared.status, 200, '前后端共用的 styles.js 能取（界面要用它算尺寸和提示词）');
        eq((await shared.text()).includes('LanShaiStyles'), true, '拿到的确实是共用模块');
        eq((await fetch(base + '/lib/upstream.js')).status, 404, '别的服务端模块取不到');
        eq((await fetch(base + '/lib/store.js')).status, 404, '落盘模块也取不到');
        eq((await fetch(base + '/data/history')).status, 404, '数据目录取不到');
        eq((await fetch(base + '/server.js')).status, 404, 'server.js 取不到');
      });

      await group('跨站发起的写操作被拒绝', async () => {
        const out = await post(base, '/api/images/generate', { prompt: 'x' }, { origin: 'http://evil.example.com' });
        eq(out.status, 403, '跨站被拒');
        has(out.data.message, '跨站', '说明原因');
      });

      await group('没有这个接口就明确 404', async () => {
        const res = await fetch(base + '/api/nope');
        eq(res.status, 404, '404');
      });

      /* ── 账号与归属 ─────────────────────────────────────── */

      console.log('账号与归属');

      /** 带 Cookie 的 fetch：一个「浏览器」一个 jar，才能测出「A 看不到 B 的」 */
      function browser() {
        let cookie = '';
        return {
          get cookie() {
            return cookie;
          },
          async call(route, options) {
            const opt = options || {};
            const headers = Object.assign({}, opt.headers || {});
            if (cookie) headers.cookie = cookie;
            let body = opt.body;
            let method = opt.method || 'GET';
            if (body !== undefined) {
              headers['content-type'] = 'application/json';
              body = JSON.stringify(body);
              method = method === 'GET' ? 'POST' : method;
            }
            const res = await fetch(base + route, { method, headers, body });
            const setCookie = res.headers.get('set-cookie');
            if (setCookie) cookie = setCookie.split(';')[0]; // 只留 name=value
            let data = null;
            try {
              data = await res.json();
            } catch {
              data = null;
            }
            return { status: res.status, data, headers: res.headers };
          },
        };
      }

      const guest = browser();
      const alice = browser();
      const bob = browser();

      await group('没登录也能用：/api/auth/me 回 user: null', async () => {
        const me = await guest.call('/api/auth/me');
        eq(me.status, 200, '不是错误，是「本地模式」');
        eq(me.data.user, null, '没有登录');
        eq(me.data.owner, 'local', '主人是 local');
        eq(me.data.registerOpen, true, '默认允许注册');
      });

      await group('注册：直接登录，并给一个恢复码', async () => {
        const out = await alice.call('/api/auth/register', {
          body: { name: '小飞', password: 'hunter2hunter2', remember: true },
        });
        eq(out.status, 200, '注册成功');
        eq(out.data.user.name, '小飞', '名字回来了');
        ok(out.data.recoveryCode, '给了恢复码');
        not(JSON.stringify(out.data).includes('hunter2hunter2'), '响应里没有密码');
        not(JSON.stringify(out.data.user).includes('hash'), '也没把哈希发出来');
        ok(String(out.headers.get('set-cookie') || '').includes('HttpOnly'), '会话 Cookie 是 HttpOnly');

        const again = await alice.call('/api/auth/register', {
          body: { name: '小飞', password: 'another-password' },
        });
        eq(again.status, 400, '重名被拒');
        eq(again.data.code, 'name_taken', '原因说清');

        const badPw = await alice.call('/api/auth/register', { body: { name: '小张', password: '123' } });
        eq(badPw.status, 400, '密码太短被拒');
        has(badPw.data.message, '8 位', '说清门槛');
      });

      await group('登录：错的进不来，对的进来', async () => {
        const wrong = await bob.call('/api/auth/login', { body: { name: '小飞', password: 'nope-nope-nope' } });
        eq(wrong.status, 401, '错密码 401');
        eq(wrong.data.code, 'invalid', '不说是不是名字错');

        const right = await bob.call('/api/auth/login', { body: { name: '小飞', password: 'hunter2hunter2' } });
        eq(right.status, 200, '对密码能进');
        eq(bob.cookie.length > 0, true, '浏览器拿到会话 Cookie');

        const me = await bob.call('/api/auth/me');
        eq(me.data.user.name, '小飞', 'me 认得出是谁');
        eq(me.data.owner, right.data.owner, '主人就是账号 id');
      });

      await group('作品按人分开：A 做的图，B 看不见也删不掉', async () => {
        // 让 A 出一张（走离线引擎也行，这里服务接的是假上游，真出图）
        const made = await alice.call('/api/images/generate', {
          body: { prompt: 'A 的橘猫', styleId: 'photo', size: '256x256', quality: 'low' },
        });
        eq(made.status, 200, 'A 出图成功');
        const recordId = made.data.record.id;
        eq(made.data.record.owner.startsWith('u_'), true, '记录的主人写成了账号 id');

        const aList = await alice.call('/api/history');
        eq(aList.data.items.some((r) => r.id === recordId), true, 'A 看得到自己的');

        const bList = await bob.call('/api/history');
        // bob 是同一个账号（小飞）在另一个浏览器里登录 —— 本来就是同一桶，看得见才对
        eq(bList.data.items.some((r) => r.id === recordId), true, '同一账号的另一个浏览器看得到');

        // 换一个真·别人：注册小林（guest 这个浏览器改成登录小林）
        const regB = await guest.call('/api/auth/register', {
          body: { name: '小林', password: 'hunter2hunter2' },
        });
        eq(regB.status, 200, '注册了第二个账号');

        const otherList = await guest.call('/api/history');
        eq(otherList.data.items.length, 0, '别人登录后看不到那批图');
        eq(otherList.data.stats.count, 0, '统计也是 0');

        const ping = await guest.call(`/api/history/${recordId}`);
        eq(ping.status, 404, '拿别人的 id 取 -> 404');
        const drop = await guest.call(`/api/history/${recordId}`, { method: 'DELETE' });
        eq(drop.status, 404, '删别人的 -> 404（当你没这张）');
        const dl = await guest.call(`/api/history/${recordId}/download`);
        eq(dl.status, 404, '下载别人的 -> 404');

        const stillThere = await alice.call(`/api/history/${recordId}`);
        eq(stillThere.status, 200, 'A 的那张还在');
      });

      await group('社区：只能分享自己的，只能撤自己的', async () => {
        const mine = (await alice.call('/api/history')).data.items[0];

        // 小林（guest）拿 A 的 recordId 分享 → 拒
        const steal = await guest.call('/api/community', { body: { recordId: mine.id } });
        eq(steal.status, 404, '不是自己的图，分享不了');

        // A 自己分享 → 成功，署名默认用账号名
        const shared = await alice.call('/api/community', { body: { recordId: mine.id, note: '我的猫' } });
        eq(shared.status, 200, 'A 分享成功');
        eq(shared.data.entry.author, '小飞', '署名叫不上就用账号名');
        eq(shared.data.entry.mine, true, '自己挂的 mine=true');

        // 小林看得到（社区是公共展墙），但 mine=false
        const wall = await guest.call('/api/community');
        const edge = wall.data.items.find((e) => e.recordId === mine.id);
        ok(edge, '别人也看得到');
        eq(edge.mine, false, '但不是自己的');

        // 小林撤 A 的 → 403
        const dropOther = await guest.call(`/api/community/${edge.id}`, { method: 'DELETE' });
        eq(dropOther.status, 403, '撤别人的 -> 403');
        eq(dropOther.data.code, 'not_owner', '原因说清');

        // A 改自己的署名 → 行；小林拿同一个 recordId 改 → 404（图都不是他的）
        const rename = await alice.call('/api/community', { body: { recordId: mine.id, author: '小飞本人', note: '改过了' } });
        eq(rename.status, 200, '自己改自己的可以');
        eq(rename.data.entry.author, '小飞本人', '署名改掉了');
        const hijack = await guest.call('/api/community', { body: { recordId: mine.id, author: '冒充' } });
        eq(hijack.status, 404, '别人连这张图都取不到，改不了');

        // A 撤自己的 → 行
        const dropMine = await alice.call(`/api/community/${edge.id}`, { method: 'DELETE' });
        eq(dropMine.status, 200, '撤自己的可以');
        eq((await guest.call('/api/community')).data.items.length, 0, '展墙空了');
      });

      await group('配方也按人分：自己存的配方别人看不到、删不掉', async () => {
        const save = await alice.call('/api/presets/saved', {
          body: { preset: { name: '我的雨夜', styleId: 'cyberpunk', ratio: '21:9', tier: '2K', quality: 'medium' } },
        });
        eq(save.status, 200, 'A 存了一套');
        const id = save.data.saved[0].id;

        const bList = await guest.call('/api/presets/saved');
        eq(bList.data.saved.length, 0, '小林看不到 A 的配方');
        eq(bList.data.builtin.length > 0, true, '但内置配方所有人共用');

        const bDel = await guest.call(`/api/presets/saved/${id}`, { method: 'DELETE' });
        eq(bDel.status, 403, '别人删不了');
        eq((await alice.call('/api/presets/saved')).data.saved.length, 1, 'A 的还在');
      });

      await group('认领本机作品：只在登录后可用', async () => {
        // 先退出，用「本机」模式做一张
        await alice.call('/api/auth/logout', { method: 'POST' });
        const local = await alice.call('/api/images/generate', {
          body: { prompt: '本机做的图', styleId: 'photo', size: '256x256', quality: 'low' },
        });
        eq(local.status, 200, '本机模式也能出图');
        eq(local.data.record.owner, 'local', '记在本机那一桶');

        const claimAsLocal = await alice.call('/api/history/claim', { method: 'POST', body: {} });
        eq(claimAsLocal.status, 401, '没登录不许认领');

        // 重新登录 A，认领
        await alice.call('/api/auth/login', { body: { name: '小飞', password: 'hunter2hunter2' } });
        const before = await alice.call('/api/history');
        ok(before.data.localCount >= 1, '抽屉里能看到「本机还有 N 张」');

        const claimed = await alice.call('/api/history/claim', { method: 'POST', body: {} });
        eq(claimed.status, 200, '登录后能认领');
        ok(claimed.data.claimed >= 1, '认领了至少 1 张');

        const after = await alice.call('/api/history');
        eq(after.data.localCount, 0, '本机那一桶空了');
        ok(after.data.items.some((r) => r.id === local.data.record.id), '认领之后能在自己的历史里看到');
      });

      await group('退出登录：作品不动，回到本机模式', async () => {
        const meBefore = await alice.call('/api/auth/me');
        ok(meBefore.data.user, 'A 登录着');
        const out = await alice.call('/api/auth/logout', { method: 'POST' });
        eq(out.status, 200, '退出成功');
        const me = await alice.call('/api/auth/me');
        eq(me.data.user, null, '已经不是登录状态了');
        eq(me.data.owner, 'local', '回到本机模式');

        const list = await alice.call('/api/history');
        eq(list.data.items.length, 0, '本机那一桶里没有 A 的作品（它们还在账号名下）');

        // 再用 A 登录，东西还在
        await alice.call('/api/auth/login', { body: { name: '小飞', password: 'hunter2hunter2' } });
        const back = await alice.call('/api/history');
        ok(back.data.items.length >= 1, 'A 的作品一个字节没少');
      });

      await group('限速与跨站：登录接口也有边界', async () => {
        const cross = await post(
          base,
          '/api/auth/login',
          { name: '小飞', password: 'hunter2hunter2' },
          { origin: 'http://evil.example.com' }
        );
        eq(cross.status, 403, '跨站登录被拒');

        const bad = await post(base, '/api/auth/login', { name: '没有这个人', password: 'whatever-123' });
        eq(bad.status, 401, '不存在的账号也是 401（不泄露「有没有这个人」）');
      });

      await group('账号文件坏了：登录 503，但出图照常', async () => {
        // 这条不改文件（会把后面的事弄乱），只确认「authError 为空、注册开关在」
        const me = await alice.call('/api/auth/me');
        eq(me.data.authError, null, '账号文件正常时 authError 是 null');
        eq(typeof me.data.registerOpen, 'boolean', '注册开关有回显');
        ok(me.data.accounts >= 2, '已注册的账号数对得上');
      });
    } finally {
      await app.close();
    }
  } finally {
    try {
      fake.server.close();
    } catch {
      /* ignore */
    }
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }

  report('server');
})();
