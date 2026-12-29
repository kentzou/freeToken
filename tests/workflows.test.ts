import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

const crawl = load(readFileSync(".github/workflows/crawl.yml", "utf8")) as Record<string, any>;
const deploy = load(readFileSync(".github/workflows/deploy.yml", "utf8")) as Record<string, any>;
const orCrawl = load(readFileSync(".github/workflows/crawl-openrouter.yml", "utf8")) as Record<string, any>;
const igCrawl = load(readFileSync(".github/workflows/crawl-igetoken-deals.yml", "utf8")) as Record<string, any>;
const modelsCrawl = load(readFileSync(".github/workflows/crawl-igetoken.yml", "utf8")) as Record<string, any>;
const lhrc = JSON.parse(readFileSync(".lighthouserc.json", "utf8"));

/* 反向断言只查「会被执行的那行」：yml 注释里刻意引用了旧命令原文作说明（如 crawl.yml 的
   `git add data pending` 教训、本文件 openrouter 那条的「刻意不跑 npm ci」），
   不剔注释行会把自己写的注释判成回归。 */
const cmds = (steps: string) => steps.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
const runs = (job: { steps: { run?: string }[] }) => job.steps.map((s) => s.run || "").join("\n");

describe("workflow 结构红线（真实执行列入线上步骤，这里锁死形态）", () => {
  it("crawl.yml：6 小时 cron + dispatch + issue_comment 三入口；数据 commit 只在真变更时发生", () => {
    expect(crawl.on.schedule).toEqual([{ cron: "23 */6 * * *" }]);
    expect(Object.keys(crawl.on)).toEqual(["schedule", "workflow_dispatch", "issue_comment"]);
    expect(crawl.jobs.crawl.if).toContain("issue_comment");
    const crawlSteps = runs(crawl.jobs.crawl);
    expect(crawlSteps).toContain("npm run crawl");
    expect(crawlSteps).toContain("git diff --cached --quiet"); // 无实质变更不产生空提交
    /* 终审遗留 (C)：命令前缀判定权归 parseCommands（/i + 容忍前导空白 + 逐行解析）。
       workflow 里再写 startsWith('/approve') 就成了「门比锁严」：/APPROVE、" /approve"、
       「说明文字 + 换行 + 指令」全部不会被触发。触发面只按 label，命令面只按解析器。 */
    expect(crawl.jobs.review.if).toContain("issue_comment");
    expect(crawl.jobs.review.if).toContain("contains(github.event.issue.labels.*.name, 'review')");
    expect(crawl.jobs.review.if).not.toContain("startsWith");
    expect(crawl.jobs.review.if).not.toContain("/approve");
    /* 整枝终审（M2 升为 Important）：(C) 放宽后触发面只剩 label，而 issue_comment 事件对 Issue 与
       PR 评论一视同仁——带 `review` 标签的 PR 下任何评论也会起 job，且那时 checkout 取的是 PR 合并态
       的 pending/changes.json，等于把「谁能改线上数据」的授权面从审核 Issue 扩到任意被打标 PR。
       旧 yml 的 startsWith('/approve') 前缀判定是一道偶然防线，放宽后必须显式补 PR 排除。 */
    expect(crawl.jobs.review.if).toContain("github.event.issue.pull_request == null");
    /* 评审 C1：触发面放宽后「无指令→空跑退 0」是新承诺，而 fresh checkout 里 pending/ 既未跟踪
       也不存在（review-apply 早退时不写盘、run.mjs 只在有待审条目时才写），`git add data pending`
       会 pathspec 128 把整个 job 染红。两个 job 的提交步骤都得钉住「data 恒加、pending 有才加」。 */
    const reviewSteps = runs(crawl.jobs.review);
    expect(crawlSteps).toContain("if [ -d pending ]; then git add pending; fi");
    expect(reviewSteps).toContain("if [ -d pending ]; then git add pending; fi");
    expect(cmds(crawlSteps)).not.toContain("git add data pending");
    expect(cmds(reviewSteps)).not.toContain("git add data pending");
    expect(crawl.permissions).toMatchObject({ "contents": "write", "issues": "write" });
  });

  it("deploy.yml：quality → lighthouse → deploy 三级链；红线测试与 Lighthouse 门禁都在部署前", () => {
    expect(deploy.jobs.lighthouse.needs).toBe("quality");
    expect(deploy.jobs.deploy.needs).toBe("lighthouse");
    /* 2026-12-21 #311/#312/#313 连环取消事故：cancel-in-progress:true 下最新 commit 的部署
       被更早的等待请求挤掉，站点停回旧版本。钉死 group=pages + cancel-in-progress=false：
       运行中的跑完，同组只留一个 pending 且新来者替换旧 pending。 */
    expect(deploy.concurrency).toEqual({ group: "pages", "cancel-in-progress": false });
    const q = runs(deploy.jobs.quality);
    expect(q).toContain("npm run test\n");
    expect(q).toContain("npm run seed:repro");
    expect(q).toContain("npm run test:out"); // 终审 #6：产物红线接 CI
    const names = deploy.jobs.lighthouse.steps.map((s: { name?: string; uses?: string }) => s.name || s.uses || "");
    expect(names.join("\n")).toContain("Lighthouse 门禁");
    expect(deploy.jobs.lighthouse.steps.some((s: { uses?: string }) => (s.uses || "").startsWith("treosh/lighthouse-ci-action@"))).toBe(true);
    expect(deploy.jobs.deploy.steps.some((s: { uses?: string }) => (s.uses || "").startsWith("actions/deploy-pages@"))).toBe(true);
    /* 2026-11-25 修：上传 Pages 产物必须 v4+。v3 走 artifact v3 上传面，deploy-pages 只认 artifact v4，
       症状是「上传步骤绿、deploy-pages 报 No artifacts named "github-pages"、站点停在上一次成功产物」，
       且报错里还带一句「Is githubstatus reporting issues」把人往「Pages 抖动、重跑就好」上误导
       （实测重跑 #216 照样红）。这条钉死版本，防止有人按旧文档退回 v3。 */
    const upload = deploy.jobs.deploy.steps.find((s: { uses?: string }) => (s.uses || "").startsWith("actions/upload-pages-artifact@"));
    expect(upload).toBeTruthy();
    const tag = String(upload.uses).split("@")[1];
    expect(tag).toMatch(/^v([4-9]|\d{2,})/);
    /* 2026-11-25 补：Pages「取件索引」偶发缺失（上传绿、deploy-pages 报 No artifacts named "github-pages"），
       实测 v3/v4 都会中招（#214/#215/#216/#218 红、#217 绿）。因此部署必须带一次同运行内重试：
       首次 continue-on-error，失败则等 20s 用同一份产物再试一次；两次都红才算真问题。 */
    const deploys = deploy.jobs.deploy.steps.filter((s: { uses?: string }) => (s.uses || "").startsWith("actions/deploy-pages@"));
    expect(deploys).toHaveLength(2);
    expect(deploys[0]["continue-on-error"]).toBe(true);
    const retry = deploy.jobs.deploy.steps.find((s: { id?: string }) => s.id === "page-information-retry");
    expect(retry?.if).toContain("outcome == 'failure'");
  });

  /* Node20 从 Actions runner 移除（官方 changelog：2026-09-23）后，声明 `runs.using: node20` 的
     action 会被 runner 强制提升到 node24 并打警告。2026-12-21 实测 deploy run 50707398197 的日志原文：
       「Node.js 20 is deprecated. The following actions target Node.js 20 but are being forced to run on
         Node.js 24: actions/checkout@v4, actions/configure-pages@v5, actions/setup-node@v4,
         actions/upload-artifact@ea165f8…」
     ⇒ 这些 action 已不再跑在自己声明的运行时上，属真实告警而非样式问题。
     各版本 `action.yml` 的 `runs.using` 现测（raw.githubusercontent.com 直读）：
       checkout    v4=node20 / v5=node24 / v6,v7=node24
       setup-node  v4=node20 / v5=node24 / v6,v7=node24
       configure-pages v5=node20 / v6=node24  deploy-pages v4=node20 / v5=node24
       lighthouse-ci  v11=node20 / v12,v13=node24
     2026-12-29 复查：checkout 最新 v7.0.1、setup-node 最新 v7.2.0，均 node24；checkout v6 把凭据
     改存 $RUNNER_TEMP 独立文件（git push 仍走 includeIf 生效），v7 仅拦 pull_request_target /
     workflow_run 下的 fork PR 检出，本仓触发面（push/schedule/workflow_dispatch/issue_comment）
     不受影响；setup-node v7 只是内部迁 ESM，输入输出不变。两者一并从 v5 升 v7。
     configure-pages / deploy-pages / lighthouse-ci 已是各自最新大版本，upload-pages-artifact 仍钉 v4。
     下面四条钉住「已升到 node24 那版」，并**反向**钉住 upload-pages-artifact 必须停在 v4。 */
  it("全部 action 跑在 node24：checkout/setup-node ≥v7、configure-pages ≥v6、lighthouse-ci ≥v12", () => {
    const all = [crawl, deploy, orCrawl, igCrawl, modelsCrawl];
    const uses = all.flatMap((wf) =>
      Object.values(wf.jobs as Record<string, any>).flatMap((j: any) => (j.steps || []).map((s: any) => String(s.uses || "")))
    ).filter(Boolean);
    const majors = (prefix: string) =>
      uses.filter((u) => u.startsWith(prefix)).map((u) => Number(String(u.split("@")[1]).replace(/^v/, "").split(".")[0]));
    /* 逐个断言，失败时能直接看出是哪条 action 退回旧版，而不是一句「有 node20」 */
    for (const [prefix, min] of [
      ["actions/checkout@", 7],
      ["actions/setup-node@", 7],
      ["actions/configure-pages@", 6],
      ["actions/deploy-pages@", 5],
      ["treosh/lighthouse-ci-action@", 12],
    ] as const) {
      const found = majors(prefix);
      expect(found.length, `${prefix} 在 workflow 里一处都没引用（改名或删步骤？）`).toBeGreaterThan(0);
      expect(Math.min(...found), `${prefix} 仍是 node20 版本，runner 会强制提升并告警`).toBeGreaterThanOrEqual(min);
    }
  });

  it("upload-pages-artifact 必须停在 v4：v5 内部换成 upload-artifact@v7（@actions/artifact v6），与 deploy-pages v5 的 v2 取件面不匹配", () => {
    const upload = deploy.jobs.deploy.steps.find((s: { uses?: string }) => (s.uses || "").startsWith("actions/upload-pages-artifact@"));
    expect(upload).toBeTruthy();
    const tag = String(upload.uses).split("@")[1];
    /* 实测依赖链：upload-pages-artifact@v4 内部固定 upload-artifact@v4.6.2（@actions/artifact ^2.3.2）；
       v5 内部固定 upload-artifact@v7.0.1（@actions/artifact ^6.2.0）。deploy-pages@v5.0.1 仍是 ^2.1.8，
       且它取件走 ListArtifacts 的 twirp 端点——同源但跨大版本。本仓 #214~#218 已经因「上传绿、取件空」
       连红三次，不再拿线上部署去赌这个跨版本面：宁可留着 node20 告警（v4 的内部 upload-artifact 被强制
       提升到 node24 后仍能工作，实测 #306 等多次 SUCCESS），也不引入一条会静默失败的路径。
       等 deploy-pages 升到消费 @actions/artifact v6 的版本，再一起升并把本条改成等值断言。 */
    expect(tag).toBe("v4");
  });

  it("review job 的评论者闸门（裁决 ①）：if 加 bot 排除，login 进 env，名单判定不在 yml 里", () => {
    const review = crawl.jobs.review;
    /* 四个合取项必须在同一条表达式里（终审 C1 的教训：`if:` 被写成重复键时整道 job 门形同不存在）。
       失效形态实测（§3 决策 17 M-3）：重复 `if:` 键下 js-yaml 直接抛 `duplicated mapping key`（行列号随
       插入点变化，不写死），整份 workflows.test.ts 变红——失败是**响亮**的，不是「静默丢后一段」，
       排查时别按被悄悄忽略的模型找。 */
    expect(review.if).toContain("github.event_name == 'issue_comment'");
    expect(review.if).toContain("github.event.issue.pull_request == null");
    expect(review.if).toContain("contains(github.event.issue.labels.*.name, 'review')");
    expect(review.if).toContain("!endsWith(github.event.comment.user.login, '[bot]')");
    /* 名单本体不许写进 yml：adminLogins 的唯一比对处是 crawler/allowlist.mjs（红线 1），
       这里只钉「login 传到了 CLI」。 */
    expect(review.if).not.toContain("adminLogins");
    /* §3 决策 17 I-1：只钉 `if` 会漏「名单塞进步骤 env」——变异实测（把 `TFN_ADMIN_LOGINS: ${{ toJSON(vars.adminLogins) }}`
       塞进 env）现有全部断言仍绿。steps 级补一条即可抓到（基线实测为 PASS，不会假红：js-yaml 丢注释，
       所以 yml 注释里那处 `adminLogins` 文字引用不在此扫描面内，与本钉不冲突）。 */
    expect(JSON.stringify(review.steps)).not.toContain("adminLogins");
    const gate = review.steps.find((s: { run?: string }) => (s.run || "").includes("node scripts/review-apply.mjs"));
    expect(gate.env.TFN_COMMENTER).toBe("${{ github.event.comment.user.login }}");
    expect(gate.env.ISSUE_NUMBER).toBe("${{ github.event.issue.number }}");
    /* 反向：闸门失效也不能靠 yml 兜住数据写入——提交步骤仍只在真有变更时提交 */
    expect(runs(review)).toContain("git diff --cached --quiet");
  });

  it("crawl-openrouter.yml：06:00 CST 换算成 UTC cron；零依赖不装包；只提交 data/openrouter.json 一份", () => {
    /* schedule 无 timezone 字段（Actions 不支持），06:00 Asia/Shanghai 必须写成前一日 22:00 UTC。
       toEqual 而非 toContain：多写一个 timezone 键（无效配置、给人「已经按时区跑了」的错觉）也会红。 */
    expect(orCrawl.on.schedule).toEqual([{ cron: "0 22 * * *" }]);
    expect(Object.keys(orCrawl.on)).toEqual(["schedule", "workflow_dispatch"]);
    /* 回写远端要写权限；不给 issues：这条不碰决策 #7 的两队列审核，不该有评论触发面。
       actions: write 是显式 dispatch deploy.yml 的命门（同 crawl.yml 修法），故一并钉入。 */
    expect(orCrawl.permissions).toEqual({ "contents": "write", "actions": "write" });
    const job = orCrawl.jobs.crawl;
    const all = runs(job);
    /* 抓取口径复用 package.json 的 crawl:or，与本机手工跑同一条命令——不允许 CI 与本地两套取数路径 */
    expect(all).toContain("npm run crawl:or");
    /* 刻意零依赖：openrouter.mjs 只用 node:crypto/node:fs/node:url + 内置 fetch，装包只会把 CI
       绑在 node_modules 上。断言剔注释，否则「刻意不跑 npm ci」那句注释会自己抓自己。 */
    expect(cmds(all)).not.toContain("npm ci");
    expect(cmds(all)).not.toContain("npm install");
    /* 提交面只有一份台账：把它接进 pending/tokens 的审核管道就是踩决策 #7 红线 */
    expect(cmds(all)).toContain("git add data/openrouter.json");
    expect(cmds(all)).not.toContain("git add pending");
    expect(cmds(all)).not.toMatch(/git add data(?!\/openrouter\.json)/);
    /* 抓取 fail-stop 时不产出文件，宁可台账停在前一天，也不能提交空/半成品；无实质变更不产生空提交 */
    expect(cmds(all)).toContain("if [ ! -f data/openrouter.json ]");
    expect(cmds(all)).toContain("git diff --cached --quiet");
    /* 回归钉：commit message 里的 run id 必须是 Actions 表达式 `${{ github.run_id }}`；
       写成 shell 的 ${github.run_id} 会被 bash 展开成空串——日志里那条提交看起来像没带 run 号，
       排查时无法反查是哪次调度。这里同时钉正例与错例形态。 */
    expect(cmds(all)).toContain("${{ github.run_id }}");
    expect(cmds(all)).not.toMatch(/\$\{github\./);
    /* API key 只作为可选增强传入（缺 key 时 accountQuota 整个缺席，不影响台账主体） */
    const keyStep = job.steps.find((s: { run?: string }) => (s.run || "").includes("npm run crawl:or"));
    expect(keyStep.env.OPENROUTER_API_KEY).toBe("${{ secrets.OPENROUTER_API_KEY }}");
  });

  it("crawl-igetoken-deals.yml：06:30 CST 换算成 UTC cron（分钟位 30 避开整点与相邻两条的推送窗口）；零依赖；只提交 data/igetoken-deals.json", () => {
    expect(igCrawl.on.schedule).toEqual([{ cron: "30 22 * * *" }]);
    expect(Object.keys(igCrawl.on)).toEqual(["schedule", "workflow_dispatch"]);
    expect(igCrawl.permissions).toEqual({ "contents": "write", "actions": "write" });
    const all = cmds(runs(igCrawl.jobs.crawl));
    expect(all).toContain("npm run crawl:deals");
    expect(cmds(all)).not.toContain("npm ci");
    expect(cmds(all)).not.toContain("npm install");
    /* 提交面只有一份台账：接进 pending/tokens 审核管道就是踩决策 #7 红线 */
    expect(all).toContain("git add data/igetoken-deals.json");
    expect(all).not.toContain("git add pending");
    expect(all).not.toMatch(/git add data(?!\/igetoken-deals\.json)/);
    expect(all).toContain("if [ ! -f data/igetoken-deals.json ]");
    expect(all).toContain("git diff --cached --quiet");
    expect(all).toContain("${{ github.run_id }}");
    expect(all).not.toMatch(/\$\{github\./);
    /* 上线链五条红线复刻 or 视角：dispatch 端点、ref、判败、顺序 */
    expect(all).toContain("actions/workflows/deploy.yml/dispatches");
    expect(all).toContain('{"ref":"main"}');
    expect(all).toContain("--fail-with-body");
    expect(all).toContain("git push ||");
    expect(all.indexOf("git diff --cached --quiet")).toBeLessThan(all.indexOf("dispatches"));
    /* 分钟位不为 0：官方点名整点高负载（同 crawl 病根）。这条是每日 1 档，但 iGetoken 改版窗口未知、
       抓取时刻无对外承诺，没有 or 那条「读者友好整点」的理由，所以按 crawl 口径避开整点——
       若将来改成整点，必须连本断言与注释理由一起改，别悄悄「对齐」。 */
    const fields = String(igCrawl.on.schedule[0].cron).trim().split(/\s+/);
    expect(fields).toHaveLength(5);
    expect(fields[0]).not.toBe("0");
  });

  it("crawl-igetoken.yml（/models/ 线索台账）：家族档位 23:00；只 contents:write；产 data/igetoken.json 但绝不 dispatch 部署", () => {
    /* 档位是家族排位（openrouter 22:00 / deals 22:30 / 本条 23:00 / perks 23:30），
       两条 igetoken 与 crawl.yml 的 00:23 都隔半小时，避的是「同分钟两 job 抢 main 的 rebase 窗口」。
       分钟位取 0 在这里不破 crawl.yml 的规矩：本条与左右邻居不同分钟，而 23:00 是
       crawl-igetoken-perks.yml 文件头替本条预留的档位，改它要连那份注释一起改。 */
    expect(modelsCrawl.on.schedule).toEqual([{ cron: "0 23 * * *" }]);
    expect(Object.keys(modelsCrawl.on)).toEqual(["schedule", "workflow_dispatch"]);
    /* 权限面是这条链的命门，方向与 deals/or 相反：它们要 dispatch deploy.yml 所以带 actions: write，
       本条只产线索台账（站点不读它），少一项权限就少一条能把未过红线②的竞品文案推上线的通道。 */
    expect(modelsCrawl.permissions).toEqual({ contents: "write" });
    const all = cmds(runs(modelsCrawl.jobs.crawl));
    expect(all).toContain("npm run crawl:models");
    expect(all).not.toContain("npm ci");
    expect(all).not.toContain("npm install");
    expect(all).toContain("git add data/igetoken.json");
    expect(all).not.toMatch(/git add data(?!\/igetoken\.json)/);
    expect(all).toContain("if [ ! -f data/igetoken.json ]");
    expect(all).toContain("git diff --cached --quiet");
    expect(all).toContain("${{ github.run_id }}");
    expect(all).not.toMatch(/\$\{github\./);
    /* 反向钉「不发部署」：判据是整段执行命令里既没有 dispatch 端点也没有 curl——
       将来谁要上线这份台账，必须先过红线②取证并同步改本断言，不能悄悄加一行。 */
    expect(all).not.toContain("dispatches");
    expect(all).not.toContain("curl");
    /* rebase 先于 push、且排在变更判定之后；强推一律视为回归 */
    expect(all).toContain("git pull --rebase origin main");
    expect(all.indexOf("git diff --cached --quiet")).toBeLessThan(all.indexOf("git pull --rebase origin main"));
    expect(all.indexOf("git pull --rebase origin main")).toBeLessThan(all.indexOf("git push"));
    expect(all).not.toMatch(/push[^\n]*(-f |--force)/);
  });

  it(".lighthouserc.json：三项门槛值 = spec §9 承诺值（LCP 2500ms / CLS 0.1 / A11y 0.95），URL 打本地根路径", () => {
    /* LCP/CLS 用 maxNumericValue 钉数值门槛（LCP 2500ms / CLS 0.1，= spec §9 承诺）；
       minScore:0 是为了压掉 LHCI 对未显式给出断言类型的指标自动补的 minScore 0.9 默认断言——
       首轮 CI 实测它会把 LCP 1874ms（本已 < 2500ms）按分数 0.67 误杀。 */
    expect(lhrc.ci.assert.assertions["largest-contentful-paint"]).toEqual(["error", { maxNumericValue: 2500, minScore: 0 }]);
    expect(lhrc.ci.assert.assertions["cumulative-layout-shift"]).toEqual(["error", { maxNumericValue: 0.1, minScore: 0 }]);
    expect(lhrc.ci.assert.assertions["categories:accessibility"]).toEqual(["error", { minScore: 0.95 }]);
    expect(lhrc.ci.collect.url).toEqual(["http://127.0.0.1:3000/", "http://127.0.0.1:3000/intel/workbuddy/"]);
  });

  /* §7-19：/admin 发布的人类回执作者是非 bot login，会多起一次 review job。
     数据零风险（applied=[] → changed:false → CLI 早退），代价是 runner 与一条噪声评论。
     串行闸只消「两个 review 同时写 pending/」这一种竞态，不消噪声——噪声属设计内保守表述。
     js-yaml 会把 cancel-in-progress 解析成布尔 false，写成字符串 "false" 在这条用例里会红。 */
  it("crawl.yml：review job 串行闸 group=review-apply 且 cancel-in-progress=false（§7-19）", () => {
    expect(crawl.jobs.review.concurrency).toEqual({ group: "review-apply", "cancel-in-progress": false });
    expect(crawl.jobs.crawl.concurrency).toBeUndefined();
  });
});

describe("quality job 的 lint 闸（Task 7 基座钉）", () => {
  it("deploy.yml 执行 npm run lint，且 lint 脚本带 --max-warnings=0", () => {
    /* 逐步 trim 后精确等值：整串 toContain("npm run lint") 会被 `npm run lint:fix` 这类
       改写误绿——钉的是「跑的是这条会因 warning 变红的命令」，不是「有这么个前缀」。 */
    const lintRuns = deploy.jobs.quality.steps.map((s: { run?: string }) => (s.run || "").trim()).filter(Boolean);
    expect(lintRuns).toContain("npm run lint");
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.lint).toContain("--max-warnings=0");
  });
});

/* —— 「抓到的数据必须真的上线」这条链的红线（2026-10-04 修）——
   病根：crawl 用 secrets.GITHUB_TOKEN 推 main，而 GitHub 防循环规则下由 GITHUB_TOKEN 触发的
   push 事件不创建新的 workflow run（例外只有 workflow_dispatch 与 repository_dispatch）；
   deploy.yml 靠 on: push + paths: data/** 触发，于是抓到的新卡永远躺在仓库里不上站。
   实证：bot 提交 156a82d 真实改了 data/tokens.json（直接命中 paths），deploy 全部 7 次 run 的
   head_sha 却无一例外是人工提交。修法是 push 之后显式 dispatch，故下面把这条链逐环节钉死。 */
describe("crawl → deploy 的上线链（GITHUB_TOKEN 防循环的绕行口）", () => {
  const crawlSteps = runs(crawl.jobs.crawl);
  /* 一律走 cmds()（剔注释行）：crawl.yml 的注释里我写了「--fail-with-body：dispatch 失败必须让
     本步变红」这类说明文字，不剔注释的话「把真命令删掉、只留注释」照样绿——本文件顶部那条围栏
     说的就是这件事。 */
  const shell = cmds(crawlSteps);

  it("actions: write 是 dispatch 的命门：缺它 dispatch 403，数据静默不上线", () => {
    /* 上面那条 toMatchObject 是**部分匹配**，删掉 actions 这一行它照样全绿——所以必须单独钉。
       这条权限是本轮修复唯一的前置开关，漏了不会有人发现，只表现为「站点数据不动了」。 */
    expect(crawl.permissions.actions).toBe("write");
  });

  it("push 之后显式 dispatch deploy.yml，带对 ref、且失败必须变红", () => {
    expect(shell).toContain("actions/workflows/deploy.yml/dispatches");
    /* ref 钉死 main：写成别的分支就会拿错误分支的内容去构建发布，而 dispatch 仍是 204 受理成功，
       症状同样是「站点内容不对」而非报错。 */
    expect(shell).toContain('{"ref":"main"}');
    /* 没有 --fail-with-body，dispatch 的 403 会被 curl 吞掉、step 照样绿——那就退回成
       「数据提交了、但没部署、且没人知道」，正是本轮要修的那个病。 */
    expect(shell).toContain("--fail-with-body");
  });

  it("push 失败即中止，不得继续 dispatch（否则部署一份没有新数据的产物）", () => {
    expect(shell).toContain("git push ||");
  });

  it("dispatch 排在「无实质数据变化」判定之后：无变化那条路走不到 dispatch", () => {
    /* 顺序钉（把 dispatch 挪到 git diff --cached --quiet 之前就会破）：无变化时产物不变，
       白跑一次 quality+lighthouse 约 3-4 分钟没有意义。这是防回归的第二道闸。 */
    expect(shell.indexOf("git diff --cached --quiet")).toBeLessThan(shell.indexOf("dispatches"));
  });

  it("deploy.yml 保留 workflow_dispatch 入口：它是 dispatch 的目标端点，删了会让上面的 dispatch 全部 404", () => {
    expect(Object.keys(deploy.on)).toContain("workflow_dispatch");
  });

  /* —— crawl-openrouter.yml 的同一条上线链（台账也要真的上线，复刻上面 5 条红线；
       deploy.on 含 workflow_dispatch 与 crawl 共用一条，不重复钉） —— */
  const orShell = cmds(runs(orCrawl.jobs.crawl));

  it("or：actions: write 单独钉（上面的 toEqual 已钉入全量形态，这里是上线链视角的独立闸）", () => {
    expect(orCrawl.permissions.actions).toBe("write");
  });

  it("or：push 之后显式 dispatch deploy.yml，带对 ref、且失败必须变红", () => {
    expect(orShell).toContain("actions/workflows/deploy.yml/dispatches");
    expect(orShell).toContain('{"ref":"main"}');
    expect(orShell).toContain("--fail-with-body");
  });

  it("or：push 失败即中止，不得继续 dispatch（否则部署一份没有新台账的产物）", () => {
    expect(orShell).toContain("git push ||");
  });

  it("or：dispatch 排在「台账未变」判定之后：无变化那条路走不到 dispatch", () => {
    /* openrouter 的提交步里 git diff --cached --quiet 在 if 分支内，顺序断言（indexOf 比较）仍成立 */
    expect(orShell.indexOf("git diff --cached --quiet")).toBeLessThan(orShell.indexOf("dispatches"));
  });
});

/* —— cron 档位：避开整点（2026-10-05 修）——
   病根：原档位分钟位是 0（整点）。Actions 官方文档《Events that trigger workflows》点名整点是
   高负载时段：「High load times include the start of every hour... some queued jobs may be
   dropped.」本仓实测 13 次调度的延迟（相对档位起点）最高 5.94 小时，已吃满整整一个 6h 周期，
   症状就是「档位看起来丢了」——它不是停摆，是被排队挤掉了。
   现改为分钟位 23（小时位仍是每 6 小时一次，频率未动），触发点 00:23 / 06:23 / 12:23 / 18:23 UTC，
   只把起点挪出整点那批争抢 runner 的队列。
   （本段刻意不写 cron 字面量：小时位那段里的「星号+斜杠」会提前闭合块注释，esbuild 直接报
    Unexpected "*"，整份测试文件连同其它 30 个文件一起变红——踩过一次，别再写进来。）
   只靠上面那条 toEqual 钉字面量是不够的：谁把 cron 改回整点并顺手改了这条字面量，测试照样绿、
   病照复发。所以把「分钟位 ≠ 0」单独钉死——它只管分钟，改回整点必红，改频率不误红（频率由
   上面那条 toEqual 管），两条断言各管一件事，互不遮蔽。 */
describe("cron 档位（避开官方点名的整点高负载时段）", () => {
  it("crawl 的 cron 分钟位不为 0：整点排队任务可能被丢弃", () => {
    const fields = String(crawl.on.schedule[0].cron).trim().split(/\s+/);
    expect(fields).toHaveLength(5); // 标准 5 段 cron；写成 6 段（带秒）会被 GitHub 判为非法
    expect(fields[0]).not.toBe("0");
  });

  /* —— openrouter 这条**刻意相反**：分钟位就是 0（每日 06:00 CST = 前一日 22:00 UTC）——
     为什么不跟着 crawl 一起挪走？两条的档位密度根本不同：
       crawl  一天 4 档（每 6 小时一次），延迟以小时计、且会吃满整个周期（本仓实测最高
              5.94h），所以必须把起点挪出整点那批抢 runner 的队列；
       or     一天只有 1 档，延迟几小时对「免费模型台账」这种事实型数据的新鲜度毫无影响，
              而 06:00 CST 是对读者友好的时刻（早上看正好是昨天定下来的账）。
     代价（一天 1 档的量级下，官方点名的高负载时段挤掉一次，次日自愈）远小于收益。
     所以这里的分钟位 0 是**决定**、不是遗漏——把它钉成红线，防止将来有人看到 crawl 改
     非整点就顺手把这条也「对齐」掉。（字面量由上面那条 toEqual 管，本条只钉性质：
     改回整点必红，改小时位 22 不误红——那是 06:00 CST 这个对外时刻本身的改动，
     属于要重新拍板的事，得连字面量一起改、被 review 看见。） */
  it("openrouter 的 cron 保持整点：06:00 CST = 22:00 UTC，整点是刻意选择", () => {
    const fields = String(orCrawl.on.schedule[0].cron).trim().split(/\s+/);
    expect(fields).toHaveLength(5); // 同上：5 段标准形态，防「带秒的 6 段」这种非法配置蒙混过关
    expect(fields[0]).toBe("0");
  });

  /* 防「口径泛化」这条后路：把 crawl 的「分钟位 ≠ 0」泛化成「所有 workflow 的分钟位都不为 0」，
     会让 or 的整点选择立刻变红，从而逼迫后来者把一个刻意决定悄悄改掉——泛化本身才是回归。
     本条同时看两条 workflow 的分钟位，并要求它们**方向相反**（crawl 非 0、or 为 0）。
     注意这是与上面两条独立的第三道闸：把 crawl 改成整点时它会红，把 or 改成非整点时它也会红，
     所以它在「两条都被顺手改成同一个值」时同样会红。 */
  it("两条 workflow 的分钟位口径相反且互不遮蔽：crawl 非整点、or 整点（泛化即回归）", () => {
    const crawlMinute = String(crawl.on.schedule[0].cron).trim().split(/\s+/)[0];
    const orMinute = String(orCrawl.on.schedule[0].cron).trim().split(/\s+/)[0];
    expect(crawlMinute).not.toBe("0");
    expect(orMinute).toBe("0");
  });
});
