/*!
 * 视图：关于与格式说明（js/view-about.js）
 *
 * 用户卡住的地方 90% 是「我的题库为什么没认出来」，所以这一页不写品牌故事，
 * 只写：能认什么、认的时候看哪几个字、认不出来怎么办、数据存在哪。
 */
(function () {
  'use strict';

  window.Views = window.Views || {};
  const { h } = window.ui;

  const SAMPLE = `第一章 安全生产法律法规

一、单项选择题（每题 1 分）

1. 下列哪项是安全生产的第一责任人？（ ）
A. 安全员
B. 主要负责人
C. 车间主任
D. 班组长
答案：B
解析：安全生产法规定，主要负责人全面负责。

二、多项选择题

2. 下列属于特种作业的有（ ）。
A. 电工作业 B. 高处作业 C. 文员办公 D. 焊接作业
答案：ABD

三、判断题

3. 生产经营单位可以以货币形式替代劳动防护用品。（ ）
答案：错误

四、填空题

4. 安全生产方针是安全第一、______、综合治理。
答案：预防为主

五、简答题

5. 简述事故报告的基本要求。
答案：及时、准确、完整，不得迟报、漏报、谎报、瞒报。`;

  const COLUMNS = [
    ['题型', '题型 / 类型 / 题目类型 / 试题类型'],
    ['题干', '题目 / 题干 / 试题 / 问题 / 题目内容'],
    ['选项', '选项A…选项H，或者一列「选项」里写 A.甲 B.乙 C.丙'],
    ['答案', '答案 / 正确答案 / 参考答案 / 标准答案'],
    ['解析', '解析 / 答案解析 / 试题解析 / 分析'],
    ['章节', '章节 / 所属章节 / 知识点 / 分类 / 科目'],
    ['其它', '难度（1-5）、分值、编号（会记成原题号）'],
  ];

  window.Views.about = {
    async render() {
      const wrap = h('div');

      wrap.appendChild(
        h('header', { class: 'page-head' }, [
          h('div', null, [
            h('h1', { text: '关于与格式说明' }),
            h('p', { class: 'sub', text: '朱卷是一个本地跑的刷题与模拟考试工具：题库是你的，数据也只在你机器上。' }),
          ]),
          h('a', { class: 'btn btn-primary', href: '#/upload', text: '去上传题库' }),
        ]),
      );

      const grid = h('div', { class: 'about-grid' });

      grid.appendChild(
        h('section', { class: 'card about-card' }, [
          h('h3', { text: '① 能认哪些文件' }),
          h('ul', null, [
            h('li', { html: '<code>.xlsx</code> Excel 表格 —— 按列名认，列的顺序随意' }),
            h('li', { html: '<code>.docx</code> Word 文档 —— 按排版认，分章节也行' }),
            h('li', { html: '<code>.csv</code> / <code>.tsv</code> 逗号或制表符分隔，带不带表头都行' }),
            h('li', { html: '<code>.txt</code> / <code>.md</code> 纯文本题库（GBK 编码也能读）' }),
            h('li', { html: '<code>.json</code> 数组或 <code>{questions:[…]}</code>，中英文键名都认' }),
            h('li', { text: '直接粘贴：从 Word、网页、PDF 里复制正文贴进来' }),
          ]),
        ]),
      );

      grid.appendChild(
        h('section', { class: 'card about-card' }, [
          h('h3', { text: '② 老格式怎么办' }),
          h('ul', null, [
            h('li', { text: '.xls（老 Excel）：用 Excel / WPS 打开，另存为 .xlsx' }),
            h('li', { text: '.doc（老 Word）：另存为 .docx，或者全选复制正文粘贴导入' }),
            h('li', { text: '.pdf：复制正文粘进「粘贴文本」，或另存为 .docx' }),
            h('li', { text: '.zip / .rar：先解压，再上传里面的 xlsx / docx / csv' }),
            h('li', { text: 'WPS 的 .et / .wps：另存为 .xlsx / .docx' }),
          ]),
        ]),
      );

      grid.appendChild(
        h('section', { class: 'card about-card' }, [
          h('h3', { text: '③ Excel 认哪几个列名' }),
          h('ul', null, COLUMNS.map(([name, aliases]) =>
            h('li', { html: `<b>${name}</b>：${aliases}` }),
          )),
          h('p', { class: 'muted', style: { fontSize: '12.5px', marginTop: '8px' }, text: '列名大小写、空格、括号都不敏感。实在认不出表头，会退化成「一行一题」的文本解析。' }),
        ]),
      );

      grid.appendChild(
        h('section', { class: 'card about-card' }, [
          h('h3', { text: '④ 判分规则' }),
          h('ul', null, [
            h('li', { text: '单选 / 判断：唯一答案，选对得分' }),
            h('li', { text: '多选：可以设「全对才得分」「漏选得一半」「漏选按比例」' }),
            h('li', { text: '填空：逐空比对，忽略空格、全半角、大小写、标点；支持「北京/北京市」多写法' }),
            h('li', { text: '简答 / 论述：不自动判分，标记「待自评」并给出参考答案，绝不编分数' }),
          ]),
        ]),
      );

      grid.appendChild(
        h('section', { class: 'card about-card' }, [
          h('h3', { text: '⑤ 数据在哪、怎么备份' }),
          h('ul', null, [
            h('li', { html: '题库：<code>data/banks/&lt;题库id&gt;.json</code>' }),
            h('li', { html: '进度与错题：<code>data/progress/&lt;题库id&gt;.json</code>' }),
            h('li', { text: '整目录拷走就是完整备份；删掉就是彻底清空' }),
            h('li', { text: '服务只监听 127.0.0.1，不对外开端口' }),
          ]),
        ]),
      );

      grid.appendChild(
        h('section', { class: 'card about-card' }, [
          h('h3', { text: '⑥ 练习时的快捷键' }),
          h('ul', null, [
            h('li', { html: '<code>A</code> – <code>H</code> 选选项（多选题可连按）' }),
            h('li', { html: '<code>Enter</code> 下一题 / 提交当前作答' }),
            h('li', { html: '<code>←</code> <code>→</code> 上一题 / 下一题' }),
            h('li', { text: '考试页面：方向键翻题，答题卡可点任意题号跳转' }),
          ]),
        ]),
      );

      wrap.appendChild(grid);

      wrap.appendChild(
        h('section', { class: 'card' }, [
          h('div', { class: 'card-head' }, [h('h2', { text: '一份能被识别的题库长什么样' })]),
          h('div', { style: { padding: '16px 20px', display: 'grid', gap: '12px' } }, [
            h('p', { class: 'muted', style: { fontSize: '12.5px', lineHeight: '1.8' }, text: '把下面这段贴进「粘贴文本」，就能得到 5 道题。规则其实就三条：题号打头、A/B/C/D 打头的行是选项、「答案：」后面是本钱答案。' }),
            h('pre', { class: 'sample', text: SAMPLE }),
            h('div', { style: { display: 'flex', gap: '10px' } }, [
              h('a', { class: 'btn btn-primary', href: '#/upload', text: '拿这段去试一下' }),
              h('a', { class: 'btn', href: '#/banks', text: '回我的题库' }),
            ]),
          ]),
        ]),
      );

      wrap.appendChild(
        h('p', {
          class: 'muted',
          style: { marginTop: '18px', fontSize: '12px', lineHeight: '1.9' },
          text: '朱卷 · 考试模拟台 —— 零依赖 Node 服务 + 原生前端，题库解析、组卷判分、错题本全部本地完成。',
        }),
      );

      return wrap;
    },
  };
})();
